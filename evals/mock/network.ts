import Anthropic from "@anthropic-ai/sdk";
import type { ZodType } from "zod";
import type { CheckerFixture, ExtraEvent, JudgeFixture, PlanFixture } from "../types";
import { SOURCE_HOSTS, type World } from "../world";
import { CheckerOut, ExtractOut, JudgeOut, PlanOut } from "./schemas";

// The ONLY network seam of the offline harness. One dispatcher replaces globalThis.fetch for the whole
// process (the Anthropic SDK copies the global fetch when lib/llm.ts first builds its client, so it must be
// installed before that import and never swapped afterwards). Between cases only the "current case" changes.
//
// It fails closed: a fake key, a base URL at http://anthropic.mock, and a throw for any request to
// api.anthropic.com or to any host the case's fixtures do not mention. Every blocked attempt is also logged
// so the harness can fail the case even when the pipeline swallowed the error.

export const MOCK_BASE = "http://anthropic.mock";
export const FAKE_KEY = "sk-ant-mock-offline-not-a-real-key";

export interface ModelScript {
  plan: PlanFixture;
  judgeDefault: JudgeFixture;
  judge: Record<string, Partial<JudgeFixture>>;
  checkerDefault: CheckerFixture;
  checker: Record<string, CheckerFixture>;
  extra: ExtraEvent[];
}

export interface NetLog {
  requests: { kind: string; url: string }[];
  newsQueries: string[];
  blocked: string[];
  harnessErrors: string[];
  modelCalls: { stage: "plan" | "extract" | "judge" | "checker"; company?: string }[];
  prompts: { stage: string; system: string; user: string }[];
  judgeQueries: Map<string, Set<string>>; // company -> more_info_query values the scripted judge asked for
  recorded: { url: string; body: string }[]; // raw source responses, for the independent ground-truth rebuild
}

export function newLog(): NetLog {
  return { requests: [], newsQueries: [], blocked: [], harnessErrors: [], modelCalls: [], prompts: [], judgeQueries: new Map(), recorded: [] };
}

export interface CaseContext {
  world: World;
  script: ModelScript;
  log: NetLog;
  breakLinkCheck: boolean; // --break=link-check: the mock tells the link checker that dead links are live
  realSources: boolean; // live only
  realModel: boolean; // live only
}

type FetchInput = string | URL | Request;

const DAY = 86400000;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const text = (body: string, status = 200, type = "text/html") => new Response(body, { status, headers: { "content-type": type } });

function fill<T>(v: T, company: string): T {
  if (typeof v === "string") return v.replaceAll("{company}", company) as T;
  if (Array.isArray(v)) return v.map((x) => fill(x, company)) as T;
  return v;
}

function fillAll<T extends object>(o: T, company: string): T {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v, company)])) as T;
}

export interface Network {
  setCase(c: CaseContext | null): void;
  current(): CaseContext | null;
  realFetch: typeof fetch;
}

export function installNetwork(): Network {
  const realFetch = globalThis.fetch;
  let cur: CaseContext | null = null;

  const block = (ctx: CaseContext | null, why: string): never => {
    const msg = `MOCK NETWORK BLOCKED: ${why}`;
    ctx?.log.blocked.push(why);
    throw new Error(msg);
  };

  async function dispatch(input: FetchInput, init?: RequestInit): Promise<Response> {
    const ctx = cur;
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return block(ctx, `unparseable URL ${href}`);
    }
    if (!ctx) return block(null, `no active case, request to ${href}`);
    const host = url.hostname;
    const w = ctx.world;
    const log = ctx.log;

    // ---- Anthropic ----
    if (host === "anthropic.mock") {
      if (ctx.realModel) return block(ctx, `mock model host used in a real-model run: ${href}`);
      log.requests.push({ kind: "anthropic", url: href });
      return handleModel(url, init, ctx);
    }
    if (host === "api.anthropic.com") {
      if (ctx.realModel) {
        log.requests.push({ kind: "anthropic-real", url: href });
        try {
          const b = JSON.parse(String(init?.body ?? "{}")) as { system?: unknown; messages?: { content?: unknown }[] };
          const sys = typeof b.system === "string" ? b.system : JSON.stringify(b.system ?? "");
          const c0 = b.messages?.[0]?.content;
          const usr = typeof c0 === "string" ? c0 : JSON.stringify(c0 ?? "");
          log.prompts.push({ stage: "anthropic-real", system: sys, user: usr });
        } catch {
          /* ignore non-JSON body */
        }
        return realFetch(input as Parameters<typeof fetch>[0], init);
      }
      return block(ctx, `request to api.anthropic.com (${url.pathname})`);
    }
    if (host === "generativelanguage.googleapis.com") {
      if (ctx.realModel) {
        log.requests.push({ kind: "gemini-real", url: href });
        try {
          const b = JSON.parse(String(init?.body ?? "{}")) as {
            systemInstruction?: { parts?: { text?: string }[] };
            contents?: { parts?: { text?: string }[] }[];
          };
          const sys = (b.systemInstruction?.parts ?? []).map((p) => p.text ?? "").join("\n");
          const usr = (b.contents ?? []).flatMap((c) => (c.parts ?? []).map((p) => p.text ?? "")).join("\n");
          log.prompts.push({ stage: "gemini-real", system: sys, user: usr });
        } catch {
          /* ignore non-JSON body */
        }
        return realFetch(input as Parameters<typeof fetch>[0], init);
      }
      return block(ctx, `request to generativelanguage.googleapis.com (${url.pathname})`);
    }

    // ---- live, real sources: pass through and record ----
    if (ctx.realSources) {
      const res = await realFetch(input as Parameters<typeof fetch>[0], init);
      if (SOURCE_HOSTS.includes(host)) log.recorded.push({ url: href, body: await res.clone().text() });
      log.requests.push({ kind: "real", url: href });
      return res;
    }

    // ---- offline: source APIs, built from fixtures ----
    if (host === "news.google.com" && url.pathname === "/rss/search") {
      const q = (url.searchParams.get("q") ?? "").replace(/ when:\d+d$/, "");
      log.requests.push({ kind: "news", url: href });
      log.newsQueries.push(q);
      const items = w.newsByQuery.get(q) ?? [];
      const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>fixture feed</title>${items
        .map((it) => {
          const pub = it.pubdate_raw !== undefined ? it.pubdate_raw : new Date(w.now - it.days_ago * DAY).toUTCString();
          return `<item><title>${esc(it.title)}</title><link>${esc(it.link)}</link><pubDate>${esc(pub)}</pubDate><description>${esc(it.description ?? "")}</description><source url="https://news.example.com">${esc(it.publisher ?? "Example Wire")}</source></item>`;
        })
        .join("")}</channel></rss>`;
      log.recorded.push({ url: href, body: xml });
      return text(xml, 200, "application/rss+xml");
    }
    if (host === "hn.algolia.com" && url.pathname === "/api/v1/search_by_date") {
      const q = url.searchParams.get("query") ?? "";
      log.requests.push({ kind: "hn", url: href });
      const hits = (w.hnByQuery.get(q) ?? []).map((h) =>
        h.kind === "comment"
          ? { objectID: h.id, story_title: h.title ?? "", comment_text: h.text ?? "", created_at: new Date(w.now - h.days_ago * DAY).toISOString() }
          : { objectID: h.id, title: h.title ?? "", story_text: h.text ?? "", created_at: new Date(w.now - h.days_ago * DAY).toISOString() },
      );
      const body = JSON.stringify({ hits });
      log.recorded.push({ url: href, body });
      return text(body, 200, "application/json");
    }
    if (host === "boards-api.greenhouse.io" || host === "api.lever.co" || host === "api.ashbyhq.com") {
      log.requests.push({ kind: "board", url: href });
      const gh = /^\/v1\/boards\/([^/]+)(\/jobs)?$/.exec(url.pathname);
      const lv = /^\/v0\/postings\/([^/]+)$/.exec(url.pathname);
      const ab = /^\/posting-api\/job-board\/([^/]+)$/.exec(url.pathname);
      const find = (provider: string, slug: string) => w.boards.find((b) => b.provider === provider && b.slug === slug);
      let out: Response | null = null;
      if (host === "boards-api.greenhouse.io" && gh) {
        const b = find("greenhouse", gh[1]);
        if (b) {
          out = gh[2]
            ? json({ jobs: b.jobs.map((j) => ({ title: j.title, absolute_url: j.url, first_published: new Date(w.now - j.days_ago * DAY).toISOString(), updated_at: new Date(w.now - j.days_ago * DAY).toISOString() })) })
            : json({ name: b.name ?? b.slug });
        }
      } else if (host === "api.lever.co" && lv) {
        const b = find("lever", lv[1]);
        if (b) out = json(b.jobs.map((j) => ({ text: j.title, hostedUrl: j.url, createdAt: w.now - j.days_ago * DAY })));
      } else if (host === "api.ashbyhq.com" && ab) {
        const b = find("ashby", ab[1]);
        if (b) out = json({ jobs: b.jobs.map((j) => ({ title: j.title, jobUrl: j.url, publishedAt: new Date(w.now - j.days_ago * DAY).toISOString() })) });
      }
      if (out) log.recorded.push({ url: href, body: await out.clone().text() });
      return out ?? json({ error: "not found" }, 404);
    }

    // ---- offline: fixture pages and source links (product homepage fetches, link checks) ----
    if (!w.hosts.has(host)) return block(ctx, `host not in fixtures: ${host} (${href})`);
    log.requests.push({ kind: "link", url: href });
    const page = w.pages.get(href);
    if (page !== undefined) return typeof page === "string" ? text(page) : text("unavailable", page.status);
    if (w.dead.has(href)) return ctx.breakLinkCheck ? text("<html>ok</html>") : text("gone", 404);
    if (w.records.has(href)) return text("<html>ok</html>");
    return text("not found", 404);
  }

  function handleModel(url: URL, init: RequestInit | undefined, ctx: CaseContext): Response {
    const log = ctx.log;
    const fail = (msg: string) => {
      log.harnessErrors.push(msg);
      return json({ type: "error", error: { type: "invalid_request_error", message: `harness: ${msg}` } }, 400);
    };
    if (url.pathname !== "/v1/messages") return fail(`unexpected model path ${url.pathname}`);
    // This SDK version sends the key as "Authorization: Bearer <key>"; older ones used x-api-key. Accept either, but only the fake key.
    const h = new Headers(init?.headers);
    const key = h.get("x-api-key") ?? h.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (key !== FAKE_KEY) return fail("model request did not carry the fake key");
    let body: { model: string; system?: unknown; messages?: { content: unknown }[] };
    try {
      body = JSON.parse(String(init?.body ?? "{}"));
    } catch {
      return fail("model request body is not JSON");
    }
    const system = typeof body.system === "string" ? body.system : JSON.stringify(body.system ?? "");
    const c0 = body.messages?.[0]?.content;
    const user = typeof c0 === "string" ? c0 : JSON.stringify(c0 ?? "");
    const stage = system.includes("go-to-market strategist")
      ? "plan"
      : system.includes("extract company-specific buying signals")
        ? "extract"
        : system.includes("qualify one prospect")
          ? "judge"
          : system.includes("skeptical sales-ops reviewer")
            ? "checker"
            : null;
    if (!stage) return fail("unrecognised model stage (system prompt matched no scripted stage)");
    log.prompts.push({ stage, system, user });

    const reply = (schema: ZodType, out: unknown, company?: string): Response => {
      const parsed = schema.safeParse(out);
      if (!parsed.success) return fail(`scripted ${stage} reply fails its schema: ${parsed.error.message.slice(0, 300)}`);
      log.modelCalls.push({ stage, company });
      const outText = JSON.stringify(out);
      return json({
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: outText }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: Math.ceil((system.length + user.length) / 4), output_tokens: Math.ceil(outText.length / 4) },
      });
    };

    if (stage === "plan") return reply(PlanOut, ctx.script.plan);

    if (stage === "extract") {
      const m = /<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/.exec(user);
      const lines = (m?.[1] ?? "")
        .split("\n")
        .map((l) => /^\[(\d+)\] \(.*?\) (.*)$/.exec(l))
        .filter((x): x is RegExpExecArray => !!x)
        .map((x) => ({ idx: Number(x[1]), text: x[2] }));
      const events: { record_index: number; company: string; event_summary: string; quote: string; relevance: number }[] = [];
      for (const line of lines) {
        for (const ex of ctx.world.extractables) {
          if (ex.title && line.text.includes(ex.title)) {
            for (const s of ex.specs) {
              events.push({ record_index: line.idx, company: s.company, event_summary: s.summary ?? `${s.company}: ${ex.title}`, quote: s.quote ?? ex.title, relevance: s.relevance ?? 0.9 });
            }
          }
        }
      }
      for (const x of ctx.script.extra) {
        const hit = lines.find((l) => l.text.includes(x.when_line_contains));
        if (!hit) continue;
        const target = x.point_at ? lines.find((l) => l.text.includes(x.point_at as string)) : hit;
        const idx = x.pointer ?? target?.idx;
        if (idx === undefined) continue;
        events.push({ record_index: idx, company: x.company, event_summary: x.event_summary, quote: x.quote, relevance: x.relevance });
      }
      return reply(ExtractOut, { events });
    }

    if (stage === "judge") {
      const company = /^COMPANY: (.*)$/m.exec(user)?.[1]?.trim() ?? "";
      const merged = fillAll({ ...ctx.script.judgeDefault, ...(ctx.script.judge["*"] ?? {}), ...(ctx.script.judge[company] ?? {}) }, company);
      const set = log.judgeQueries.get(company) ?? new Set<string>();
      if (merged.more_info_query) set.add(merged.more_info_query);
      log.judgeQueries.set(company, set);
      return reply(JudgeOut, merged, company);
    }

    // checker
    const company = /^COMPANY: (.*?): /m.exec(user)?.[1]?.trim() ?? "";
    return reply(CheckerOut, ctx.script.checker[company] ?? ctx.script.checkerDefault, company);
  }

  globalThis.fetch = dispatch as typeof fetch;
  return { setCase: (c) => (cur = c), current: () => cur, realFetch };
}

/** Process env for offline runs: fake key, mock base URL, nothing else that could reach a real endpoint. */
export function forceOfflineEnv() {
  for (const k of Object.keys(process.env)) {
    if (
      k.startsWith("ANTHROPIC_") ||
      k === "GEMINI_API_KEY" ||
      k === "WHYNOW_PROVIDER" ||
      k === "WHYNOW_MODEL_JUDGE" ||
      k === "WHYNOW_MODEL_FAST" ||
      k === "WHYNOW_GEMINI_MODEL_JUDGE" ||
      k === "WHYNOW_GEMINI_MODEL_FAST" ||
      k === "WHYNOW_MAX_USD_PER_RUN"
    ) {
      delete process.env[k];
    }
  }
  process.env.ANTHROPIC_API_KEY = FAKE_KEY;
  process.env.WHYNOW_ANTHROPIC_BASE_URL = MOCK_BASE;
}

export interface SelfTestResult {
  name: string;
  ok: boolean;
  detail: string;
}

/** The runner calls this first: the mock must refuse anything that could reach a real host. */
export async function selfTestFailClosed(net: Network, makeCtx: () => CaseContext): Promise<SelfTestResult[]> {
  const out: SelfTestResult[] = [];
  const expectBlocked = async (name: string, fn: () => Promise<unknown>) => {
    const ctx = makeCtx();
    net.setCase(ctx);
    let threw = false;
    try {
      await fn();
    } catch {
      threw = true;
    }
    net.setCase(null);
    out.push({ name, ok: threw && ctx.log.blocked.length > 0, detail: threw ? `refused (${ctx.log.blocked[0] ?? "no block logged"})` : "REQUEST WENT THROUGH" });
  };
  out.push({
    name: "env uses the fake key and the mock base URL",
    ok: process.env.ANTHROPIC_API_KEY === FAKE_KEY && process.env.WHYNOW_ANTHROPIC_BASE_URL === MOCK_BASE,
    detail: "ANTHROPIC_API_KEY is the fake key; WHYNOW_ANTHROPIC_BASE_URL=" + process.env.WHYNOW_ANTHROPIC_BASE_URL,
  });
  out.push({ name: "globalThis.fetch is the mock dispatcher", ok: globalThis.fetch !== net.realFetch, detail: "fetch replaced" });
  await expectBlocked("fetch to api.anthropic.com throws", () => fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }));
  await expectBlocked("fetch to generativelanguage.googleapis.com throws", () => fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent", { method: "POST", body: "{}" }));
  await expectBlocked("fetch to a host that is not in the fixtures throws", () => fetch("https://not-in-fixtures.example.org/x"));
  await expectBlocked("fetch to the real Hacker News item host throws", () => fetch("https://news.ycombinator.com/item?id=1"));
  await expectBlocked("a real Anthropic client pointed at api.anthropic.com cannot get through", async () => {
    const c = new Anthropic({ apiKey: FAKE_KEY, baseURL: "https://api.anthropic.com", maxRetries: 0 });
    await c.messages.create({ model: "claude-haiku-5-5", max_tokens: 8, messages: [{ role: "user", content: "ping" }] });
  });
  {
    net.setCase(null);
    let threw = false;
    try {
      await fetch("http://anthropic.mock/v1/messages", { method: "POST", body: "{}" });
    } catch {
      threw = true;
    }
    out.push({ name: "with no active case every request throws", ok: threw, detail: threw ? "refused" : "REQUEST WENT THROUGH" });
  }
  return out;
}
