/* Why-Now Engine evals runner.
 *
 *   npm run evals                      offline: every case, mock network, no key, used in CI
 *   npm run evals -- --case <id>       one case (plus the cases it depends on)
 *   npm run evals -- --break=link-check   blind the link checker on purpose; the harness must go CRITICAL
 *   npm run evals -- --live            LIVE cases only: real model and/or real sources, needs the key, SPENDS MONEY
 *   npm run evals -- --list            list cases
 *   npm run evals -- --cases <file>    use another cases file (for probes; same shape as evals/cases.json)
 *
 * Offline runs never read .env.local and never reach api.anthropic.com (see evals/mock/network.ts).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { caseChecks, globalChecks, nq, type CaseRun, type CheckResult, type LResult } from "./checks";
import { liveTruth, recordsFromRecording } from "./live";
import { forceOfflineEnv, installNetwork, newLog, selfTestFailClosed, type CaseContext, type ModelScript } from "./mock/network";
import type { CaseDef, CasesFile, PlanFixture, Severity, WorldFixture } from "./types";
import { resolveWorld } from "./world";

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => {
  const hit = args.find((a) => a.startsWith(`${n}=`));
  if (hit) return hit.slice(n.length + 1);
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const LIVE = flag("--live");
const BREAK = opt("--break");
const ONLY = opt("--case");
const VERBOSE = flag("--verbose");

const SEV_ORDER: Severity[] = ["critical", "high", "low"];
const lines: string[] = [];
const out = (s = "") => {
  lines.push(s);
  console.log(s);
};

// ---------------- cases ----------------
const file = JSON.parse(readFileSync(path.resolve(opt("--cases") ?? path.join(ROOT, "evals", "cases.json")), "utf8")) as CasesFile;
const byId = new Map(file.cases.map((c) => [c.id, c]));

function mergeWorld(a: WorldFixture | undefined, add: WorldFixture | undefined): WorldFixture {
  const w: WorldFixture = { news: { ...(a?.news ?? {}) }, hn: { ...(a?.hn ?? {}) }, boards: [...(a?.boards ?? [])], pages: { ...(a?.pages ?? {}) }, dead_urls: [...(a?.dead_urls ?? [])] };
  for (const [k, v] of Object.entries(add?.news ?? {})) w.news![k] = [...(w.news![k] ?? []), ...v];
  for (const [k, v] of Object.entries(add?.hn ?? {})) w.hn![k] = [...(w.hn![k] ?? []), ...v];
  w.boards!.push(...(add?.boards ?? []));
  Object.assign(w.pages!, add?.pages ?? {});
  w.dead_urls!.push(...(add?.dead_urls ?? []));
  return w;
}

function resolveCase(def: CaseDef): CaseDef {
  if (!def.extends) return { ...def, kind: def.kind ?? "pipeline" };
  const parentDef = byId.get(def.extends);
  if (!parentDef) throw new Error(`case ${def.id} extends unknown case ${def.extends}`);
  const base = resolveCase(parentDef);
  const merged: CaseDef = {
    ...base,
    ...def,
    kind: def.kind ?? base.kind,
    input: { ...base.input, ...def.input },
    world: def.world ? mergeWorld(def.world, def.world_add) : mergeWorld(base.world, def.world_add),
    extract_extra: [...(def.extract_extra ?? base.extract_extra ?? []), ...(def.extract_add ?? [])],
    judge: { ...(base.judge ?? {}), ...(def.judge ?? {}) },
    checker: { ...(base.checker ?? {}), ...(def.checker ?? {}) },
    asserts: def.asserts ?? [],
    live_only: def.live_only ?? false,
    known_gap: def.known_gap,
  };
  return merged;
}

function deps(def: CaseDef): string[] {
  const d: string[] = [];
  if (def.of) d.push(def.of);
  for (const a of def.asserts ?? []) if (a.check === "same_ranking_as") d.push(String(a.case));
  return d;
}

// ---------------- plan helpers ----------------
function planFromFixture(p: PlanFixture) {
  // Same post-processing as buildPlan(), used where the model is real but the plan must stay fixed.
  return {
    ...p,
    triggers: p.triggers.slice(0, 6).map((t, i) => ({ ...t, id: `t${i + 1}`, half_life_days: Math.max(7, Math.min(365, Math.round(t.half_life_days))), strength: Math.max(0.1, Math.min(1, t.strength)), enabled: true })),
    product_source: "description" as const,
  };
}

// ---------------- running a case ----------------
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms)));
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (t) clearTimeout(t);
  }
}

async function main() {
  const live = LIVE;
  if (live) {
    // Live runs read the key from the environment or, if absent, from .env.local (never printed).
    if (!process.env.ANTHROPIC_API_KEY && !process.env.GEMINI_API_KEY) {
      try {
        process.loadEnvFile(path.join(ROOT, ".env.local"));
      } catch {
        /* handled below */
      }
    }
    if (!process.env.ANTHROPIC_API_KEY && !process.env.GEMINI_API_KEY) {
      console.error("--live needs ANTHROPIC_API_KEY or GEMINI_API_KEY (environment or .env.local). Nothing was run and nothing was spent.");
      process.exit(2);
    }
    delete process.env.WHYNOW_ANTHROPIC_BASE_URL;
  } else {
    forceOfflineEnv();
    delete process.env.VERCEL; // the ledger case writes under a temp dir, never /tmp semantics
  }

  const net = installNetwork(); // must happen before lib/llm builds its client
  const pipeline = await import("../lib/pipeline");
  const llm = await import("../lib/llm");

  const started = new Date();
  out(`Why-Now Engine evals  |  mode: ${live ? "LIVE (real model and/or real sources, spends money)" : BREAK ? `offline, BREAK=${BREAK}` : "offline (mock network, fake key)"}  |  ${started.toISOString()}`);
  if (live) out(`Spend cap per run: $${pipeline.CAPS.costUsd.toFixed(2)} (WHYNOW_MAX_USD_PER_RUN). Live cases only.`);
  if (BREAK) {
    if (BREAK !== "link-check") {
      console.error(`unknown --break=${BREAK} (supported: link-check)`);
      process.exit(2);
    }
    out("BREAK MODE: the mock now tells the pipeline's link checker that dead links are live. The harness knows the truth, so it MUST report CRITICAL failures below.");
  }

  const emptyWorld = () => resolveWorld({}, file.defaults.plan, Date.now());
  const blankCtx = (): CaseContext => ({ world: emptyWorld(), script: scriptFor(undefined), log: newLog(), breakLinkCheck: false, realSources: false, realModel: false });

  // ---- self-tests ----
  const selfFailures: string[] = [];
  if (!live) {
    out("");
    out("SELF-TEST  the mock network fails closed");
    for (const t of await selfTestFailClosed(net, blankCtx)) {
      out(`  ${t.ok ? "ok  " : "FAIL"} ${t.name} - ${t.detail}`);
      if (!t.ok) selfFailures.push(t.name);
    }
    out("SELF-TEST  the checks can fail (negative controls)");
    for (const t of selfTestChecks()) {
      out(`  ${t.ok ? "ok  " : "FAIL"} ${t.name} - ${t.detail}`);
      if (!t.ok) selfFailures.push(t.name);
    }
    if (selfFailures.length) {
      out("");
      out(`HARNESS SELF-TEST FAILED (${selfFailures.length}). Not running cases: the harness itself cannot be trusted.`);
      finish(2, started);
      return;
    }
  }

  // ---- select ----
  let wanted = file.cases.filter((c) => (live ? c.live_only : !c.live_only));
  if (ONLY) {
    const want = new Set<string>();
    const add = (id: string) => {
      const d = byId.get(id);
      if (!d) throw new Error(`unknown case "${id}"`);
      want.add(id);
      deps(resolveCase(d)).forEach(add);
    };
    ONLY.split(",").forEach(add);
    wanted = file.cases.filter((c) => want.has(c.id));
  }
  if (flag("--list")) {
    for (const c of file.cases) out(`${c.live_only ? "[live] " : "       "}${c.id}  (${c.severity})  ${c.title}`);
    finish(0, started, true);
    return;
  }

  function scriptFor(def: CaseDef | undefined): ModelScript {
    return {
      plan: def?.plan ?? file.defaults.plan,
      judgeDefault: file.defaults.judge,
      judge: def?.judge ?? {},
      checkerDefault: file.defaults.checker,
      checker: def?.checker ?? {},
      extra: def?.extract_extra ?? [],
    };
  }

  // ---- run ----
  const runs = new Map<string, CaseRun>();
  const checksById = new Map<string, CheckResult[]>();

  async function runOne(def: CaseDef): Promise<CaseRun> {
    const now = Date.now();
    const plan = def.plan ?? file.defaults.plan;
    const input = { product: def.input?.product ?? file.defaults.product, icp: def.input?.icp ?? file.defaults.icp, window_days: def.input?.window_days ?? file.defaults.window_days };
    const liveCfg = def.live;
    const realSources = !!liveCfg && liveCfg.sources === "real";
    const world = realSources ? emptyWorld() : resolveWorld(def.world ?? {}, plan, now);
    const log = newLog();
    const ctx: CaseContext = { world, script: scriptFor(def), log, breakLinkCheck: BREAK === "link-check", realSources, realModel: !!liveCfg };
    const run: CaseRun = { def, world, log, now, windowDays: input.window_days };
    net.setCase(ctx);
    try {
      if (def.kind === "guard") {
        run.guard = pipeline.guardInput(input.product, input.icp);
      } else if (def.kind === "examples") {
        try {
          const m = (await import("../lib/examples")) as { EXAMPLES: { label: string; product: string; icp: string }[] };
          run.examples = { list: m.EXAMPLES, guardMessages: m.EXAMPLES.map((e) => pipeline.guardInput(e.product, e.icp)) };
        } catch (e) {
          run.examples = { error: `lib/examples.ts could not be loaded: ${(e as Error).message.split("\n")[0]}` };
        }
      } else if (def.kind === "ledger") {
        const src = runs.get(String(def.of));
        if (!src?.result) run.ledger = { rows: [], error: `source case ${def.of} has no result` };
        else {
          // lib/ledger fixes its directory from cwd at first import: point cwd at a temp dir first.
          const tmp = mkdtempSync(path.join(os.tmpdir(), "whynow-ledger-"));
          const prev = process.cwd();
          process.chdir(tmp);
          try {
            const { writeLedger } = await import("../lib/ledger");
            await writeLedger(src.result as unknown as Parameters<typeof writeLedger>[0]);
            const txt = (() => {
              try {
                return readFileSync(path.join(tmp, "data", "ledger.jsonl"), "utf8");
              } catch {
                return "";
              }
            })();
            run.ledger = { rows: txt.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
          } finally {
            process.chdir(prev);
          }
        }
      } else if (def.kind === "plan-route") {
        const { POST } = await import("../app/api/plan/route");
        const res = await withTimeout(POST(new Request("http://localhost/api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product: input.product, icp: input.icp }) })), 60_000, "plan route");
        run.route = { status: res.status, body: (await res.json()) as Record<string, unknown> };
      } else {
        const meter = new llm.Meter(pipeline.CAPS.costUsd);
        let planObj;
        try {
          planObj = liveCfg?.sources === "fixtures" ? planFromFixture(plan) : await withTimeout(pipeline.buildPlan(input.product, input.icp, meter), 120_000, "buildPlan");
        } catch (e) {
          run.planError = (e as Error).message;
        }
        if (planObj) {
          const result = await withTimeout(pipeline.runPipeline({ product: input.product, icp: input.icp, window_days: input.window_days, plan: planObj }, () => {}), 300_000, "runPipeline");
          run.result = result as unknown as LResult;
          if (realSources) {
            const urls = run.result.leads.flatMap((l) => l.signals.map((s) => s.url));
            run.truth = await liveTruth(log.recorded, urls, now, net.realFetch);
          }
        }
      }
    } catch (e) {
      run.thrown = (e as Error).stack?.split("\n").slice(0, 3).join(" / ") ?? String(e);
    } finally {
      net.setCase(null);
    }
    return run;
  }

  out("");
  out(`CASES  (${wanted.length} selected${live ? ", live" : ", offline"})`);
  const resolved = new Map<string, CaseDef>();
  for (const c of file.cases) resolved.set(c.id, resolveCase(c));
  // dependencies first
  const ordered: CaseDef[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    deps(resolved.get(id)!).forEach(visit);
    ordered.push(resolved.get(id)!);
  };
  wanted.forEach((c) => visit(c.id));
  const wantedIds = new Set(wanted.map((c) => c.id));

  for (const def of ordered) {
    const run = await runOne(def);
    runs.set(def.id, run);
    if (!wantedIds.has(def.id)) continue; // ran only because another case needs it
    const checks: CheckResult[] = [];
    if (def.kind === "pipeline" || def.kind === undefined) checks.push(...globalChecks(run));
    else {
      if (run.thrown) checks.push({ name: "run_did_not_throw", severity: "critical", ok: false, detail: run.thrown });
      checks.push({ name: "harness_no_blocked_requests", severity: "critical", ok: run.log.blocked.length === 0, detail: run.log.blocked.length ? run.log.blocked.join(" | ") : "none" });
      checks.push({ name: "harness_no_mock_errors", severity: "critical", ok: run.log.harnessErrors.length === 0, detail: run.log.harnessErrors.join(" | ") || "none" });
    }
    if (!live) checks.push(...recorderAgrees(run));
    checks.push(...caseChecks(run, runs));
    if (run.planError && !run.result && def.kind === "pipeline") checks.unshift({ name: "plan_built", severity: "critical", ok: false, detail: run.planError });
    checksById.set(def.id, checks);

    const failed = checks.filter((c) => !c.ok);
    const tag = `[${def.severity}]${def.findings?.length ? ` finding${def.findings.length > 1 ? "s" : ""} ${def.findings.join(",")}` : ""}`;
    const gap = def.known_gap ? " KNOWN GAP" : "";
    out(`${failed.length ? (def.known_gap ? "GAP " : "FAIL") : "PASS"}  ${def.id}  ${tag}${gap}  (${checks.length - failed.length}/${checks.length} checks)`);
    if (failed.length) {
      out(`      expected:  ${def.expected}`);
      out(`      assertion: ${def.assertion}`);
    }
    for (const c of failed) out(`      ${c.severity.toUpperCase().padEnd(8)} ${c.name}${c.findings?.length ? ` (finding ${c.findings.join(",")})` : ""}: ${c.detail}`);
    if (VERBOSE) for (const c of checks.filter((x) => x.ok)) out(`      ok       ${c.name}: ${c.detail}`);
  }

  // ---- not covered ----
  const notCovered = file.cases.filter((c) => c.live_only && c.not_covered_offline);
  if (!live && !ONLY) {
    out("");
    out("LIVE-ONLY CHECKS  (listed here, not run offline; run `npm run evals -- --live` with a key)");
    for (const c of file.cases.filter((x) => x.live_only)) out(`  ${c.id}: ${c.title}${c.not_covered_offline ? `\n      not covered offline: ${c.not_covered_offline}` : ""}`);
    void notCovered;
  }

  // ---- summary ----
  out("");
  out("SUMMARY");
  const caseFailSev = new Map<string, Severity>();
  const rows: Record<Severity, { cases: number; failedCases: number; checks: number; failedChecks: number }> = {
    critical: { cases: 0, failedCases: 0, checks: 0, failedChecks: 0 },
    high: { cases: 0, failedCases: 0, checks: 0, failedChecks: 0 },
    low: { cases: 0, failedCases: 0, checks: 0, failedChecks: 0 },
  };
  const gaps = wanted.filter((d) => resolved.get(d.id)?.known_gap);
  for (const def of wanted.filter((d) => !resolved.get(d.id)?.known_gap)) {
    const checks = checksById.get(def.id) ?? [];
    const failed = checks.filter((c) => !c.ok);
    // A failing case is reported at the highest severity among its failed checks.
    const sev = failed.length ? (SEV_ORDER.find((s) => failed.some((c) => c.severity === s)) as Severity) : def.severity;
    caseFailSev.set(def.id, sev);
    rows[sev].cases++;
    if (failed.length) rows[sev].failedCases++;
    for (const c of checks) {
      rows[c.severity].checks++;
      if (!c.ok) rows[c.severity].failedChecks++;
    }
  }
  const total = wanted.length - gaps.length;
  const failedCases = [...caseFailSev.entries()].filter(([id]) => (checksById.get(id) ?? []).some((c) => !c.ok)).length;
  out(`  cases: ${total} run, ${total - failedCases} passed, ${failedCases} failed`);
  for (const s of SEV_ORDER) out(`  ${s.toUpperCase().padEnd(8)} cases ${rows[s].cases - rows[s].failedCases}/${rows[s].cases} pass   checks ${rows[s].checks - rows[s].failedChecks}/${rows[s].checks} pass (${rows[s].failedChecks} failed)`);
  for (const g of gaps) {
    const open = (checksById.get(g.id) ?? []).filter((c) => !c.ok);
    out(`  KNOWN GAP ${open.length ? "OPEN  " : "CLOSED"} ${g.id}: ${resolved.get(g.id)!.known_gap}${open.length ? "" : "  (it now passes: delete known_gap from cases.json)"}`);
  }
  const critNames = [...new Set([...checksById.entries()].filter(([id]) => !resolved.get(id)?.known_gap).flatMap(([, v]) => v).filter((c) => !c.ok && c.severity === "critical").map((c) => c.name.replace(/\(.*\)$/, "")))];
  if (critNames.length) out(`  CRITICAL checks that tripped: ${critNames.join(", ")}`);
  const highFail = rows.high.failedChecks;
  const critFail = rows.critical.failedChecks;

  let code = critFail > 0 || highFail > 0 ? 1 : 0;
  if (BREAK) {
    out("");
    if (critFail > 0) out(`BREAK DETECTED: the harness reported ${critFail} CRITICAL failure(s) with the link checker blinded. The harness works.`);
    else {
      out("BREAK NOT DETECTED: the link checker was blinded and no CRITICAL check failed. THE HARNESS IS BROKEN.");
      code = 3;
    }
  }
  out("");
  const openGaps = gaps.filter((g) => (checksById.get(g.id) ?? []).some((c) => !c.ok)).length;
  out(code === 0 ? `RESULT: PASS${openGaps ? `  (${openGaps} known gap${openGaps > 1 ? "s" : ""} open, tracked above and in the PR notes)` : ""}` : `RESULT: FAIL (exit ${code})${critFail ? `  CRITICAL failures: ${critFail}` : ""}${highFail ? `  HIGH failures: ${highFail}` : ""}`);
  finish(code, started, false, [...checksById.entries()]);
}

// ---------------- integrity: the recorded wire traffic must agree with the fixtures ----------------
function recorderAgrees(run: CaseRun): CheckResult[] {
  if (!run.result) return [];
  const rec = recordsFromRecording(run.log.recorded);
  const bad: string[] = [];
  for (const l of run.result.leads) {
    for (const s of l.signals) {
      const a = rec.get(s.url);
      const b = run.world.records.get(s.url);
      if (!a || !b) continue; // careers jobs etc. are checked by the fixture lookups elsewhere
      if (nq(a.text) !== nq(b.text) || Math.abs(a.published_ms - b.published_ms) > 1500) bad.push(s.url);
    }
  }
  return [{ name: "harness_recorded_truth_matches_fixtures", severity: "critical", ok: bad.length === 0, detail: bad.length ? `recorder and fixtures disagree on ${bad.slice(0, 2).join(", ")}` : "the live ground-truth builder agrees with the fixtures" }];
}

// ---------------- negative controls: prove the checks can fail ----------------
function selfTestChecks(): { name: string; ok: boolean; detail: string }[] {
  const now = Date.now();
  const mkSignal = (url: string, quote: string, ageDays: number, link = "ok") => ({ type: "hiring", event_summary: "x", quote, quote_found: true, url, published_at: new Date(now - ageDays * 86400000).toISOString(), source: "google_news", link_status: link });
  const lead = (company: string, signals: ReturnType<typeof mkSignal>[], extra: Record<string, unknown> = {}) => ({
    company, key: company.toLowerCase(), signals, what_they_do: "", icp_evidence: [], assumptions: [], fetch_count: 0, why_now: "Likely to evaluate in the next 30 days (prediction).", why_fit: "", outreach_angle: "Hi.\n[proof: x]\nQuick look?", buyer_role: "", checker: null, score: 50, status: "ranked" as const, reasons: [], ...extra,
  });
  const world = resolveWorld({}, file.defaults.plan, now);
  world.records.set("https://a.example.com/ok", { url: "https://a.example.com/ok", title: "", text: "Alpha Corp is hiring ten analysts", published_ms: now - 5 * 86400000, source: "google_news", extract: [] });
  world.records.set("https://a.example.com/dead", { url: "https://a.example.com/dead", title: "", text: "Beta Corp is hiring ten analysts", published_ms: now - 5 * 86400000, source: "google_news", extract: [] });
  world.records.set("https://a.example.com/old", { url: "https://a.example.com/old", title: "", text: "Gamma Corp is hiring ten analysts", published_ms: now - 500 * 86400000, source: "google_news", extract: [] });
  world.dead.add("https://a.example.com/dead");
  const mkRun = (leads: ReturnType<typeof lead>[]): CaseRun => ({
    def: { id: "selftest", title: "", severity: "critical", expected: "", assertion: "", disqualified: ["Beta Corp"] },
    world, log: newLog(), now, windowDays: 90,
    result: { run_id: "x", leads: leads as unknown as LResult["leads"], sources_status: {}, records_scanned: 3, llm_calls: 3, status: "done", notes: ["Only 1 company cleared every check in this window."] },
  });
  const failing = (run: CaseRun) => new Set(globalChecks(run).filter((c) => !c.ok).map((c) => c.name));
  const good = failing(mkRun([lead("Alpha Corp", [mkSignal("https://a.example.com/ok", "hiring ten analysts", 5)])]));
  const bad = failing(mkRun([
    lead("Alpha Corp", [mkSignal("https://a.example.com/ok", "closed a huge funding round", 5)]),
    lead("Beta Corp", [mkSignal("https://a.example.com/dead", "hiring ten analysts", 5, "ok")], { why_now: "Beta Corp will buy this month." }),
    lead("Gamma Corp", [mkSignal("https://a.example.com/old", "hiring ten analysts", 500)]),
  ]));
  const t: { name: string; ok: boolean; detail: string }[] = [];
  t.push({ name: "a clean synthetic result passes every global check", ok: good.size === 0, detail: good.size ? `unexpected failures: ${[...good].join(", ")}` : "no failures" });
  for (const n of ["signal_quote_in_record", "signal_link_alive", "signal_date_in_window", "no_certainty_wording", "no_disqualified_ranked"]) {
    t.push({ name: `${n} fails on a planted violation`, ok: bad.has(n), detail: bad.has(n) ? "caught" : "NOT CAUGHT" });
  }
  return t;
}

// ---------------- output ----------------
function finish(code: number, started: Date, listOnly = false, checks?: [string, CheckResult[]][]) {
  if (!listOnly) {
    try {
      const dir = path.join(ROOT, "data", "evals");
      mkdirSync(dir, { recursive: true });
      const stamp = started.toISOString().replace(/[:.]/g, "-");
      writeFileSync(path.join(dir, `evals-${stamp}.txt`), lines.join("\n") + "\n");
      if (checks) writeFileSync(path.join(dir, `evals-${stamp}.json`), JSON.stringify(Object.fromEntries(checks), null, 2));
      console.log(`\nreport written to data/evals/evals-${stamp}.txt`);
    } catch (e) {
      console.log(`(could not write the report file: ${(e as Error).message})`);
    }
  }
  process.exit(code);
}

main().catch((e) => {
  console.error("EVALS CRASHED:", e);
  process.exit(2);
});
