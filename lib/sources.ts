import { XMLParser } from "fast-xml-parser";
import type { SourceRecord } from "./types";

// Source ladder (L4): official/public APIs first. No logins, no LinkedIn, no CAPTCHA-busting.
const UA = "WhyNowEngine/0.1 (research prototype)";

export function cleanHtml(html: string, cap = 8000): string {
  return html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x2F;/g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, cap);
}

async function fetchWithTimeout(url: string, ms: number, init: RequestInit = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal, headers: { "User-Agent": UA, ...(init.headers || {}) } });
  } finally {
    clearTimeout(t);
  }
}

/** Retry table: transient errors back off 1s, 2s, 4s (+jitter), then the caller skips the source. */
async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1000 * 2 ** i + Math.random() * 300));
    }
  }
  throw last;
}

export async function fetchPageText(url: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(url, 8000);
    if (!res.ok) return null;
    const html = await res.text();
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
    const meta = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i.exec(html)?.[1] ?? "";
    return cleanHtml(`${title}. ${meta}. ${html}`, 6000);
  } catch {
    return null;
  }
}

const parser = new XMLParser({ ignoreAttributes: false });

export async function googleNews(query: string, region: "US" | "IN" | "GLOBAL", windowDays: number, limit = 15): Promise<SourceRecord[]> {
  const ed = region === "IN" ? { hl: "en-IN", gl: "IN", ceid: "IN:en" } : { hl: "en-US", gl: "US", ceid: "US:en" };
  const q = `${query} when:${windowDays}d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=${ed.hl}&gl=${ed.gl}&ceid=${ed.ceid}`;
  const xml = await withRetry(async () => {
    const res = await fetchWithTimeout(url, 10000);
    if (res.status === 429 || res.status >= 500) throw new Error(`google_news ${res.status}`);
    if (!res.ok) throw new Error(`google_news ${res.status}`);
    return res.text();
  });
  const doc = parser.parse(xml);
  let items = doc?.rss?.channel?.item ?? [];
  if (!Array.isArray(items)) items = [items];
  // A record whose date cannot be parsed is skipped, never thrown: one bad pubDate used to drop every record of the trigger.
  const records: SourceRecord[] = [];
  items.slice(0, limit).forEach((it: Record<string, unknown>, i: number) => {
    const when = new Date(String(it.pubDate ?? ""));
    if (Number.isNaN(when.getTime())) return;
    const src = it.source as { "#text"?: string } | string | undefined;
    const publisher = typeof src === "string" ? src : src?.["#text"] ?? "";
    const title = String(it.title ?? "");
    records.push({
      id: `gn:${query}:${i}`,
      source: "google_news",
      publisher,
      title,
      text: cleanHtml(`${title}. ${String(it.description ?? "")}`, 600),
      url: String(it.link ?? ""),
      published_at: when.toISOString(),
    });
  });
  return records;
}

export async function hackerNews(query: string, windowDays: number, limit = 12): Promise<SourceRecord[]> {
  if (!query.trim()) return [];
  const since = Math.floor(Date.now() / 1000) - windowDays * 86400;
  const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=(story,comment)&numericFilters=created_at_i>${since}&hitsPerPage=${limit}`;
  const data = await withRetry(async () => {
    const res = await fetchWithTimeout(url, 10000);
    if (!res.ok) throw new Error(`hacker_news ${res.status}`);
    return res.json();
  });
  const records: SourceRecord[] = [];
  for (const h of (data.hits ?? []) as Record<string, string>[]) {
    const when = new Date(h.created_at);
    if (Number.isNaN(when.getTime())) continue; // same rule as Google News: an undated record is skipped, never thrown
    const title = h.title || h.story_title || "";
    records.push({
      id: `hn:${h.objectID}`,
      source: "hacker_news",
      publisher: "Hacker News",
      title,
      text: cleanHtml(`${title}. ${h.comment_text || h.story_text || ""}`, 700),
      url: `https://news.ycombinator.com/item?id=${h.objectID}`,
      published_at: when.toISOString(),
    });
  }
  return records;
}

/** Live link check for leads that reach the ranked list. */
export async function checkLink(url: string): Promise<"ok" | "dead" | "timeout"> {
  try {
    const res = await fetchWithTimeout(url, 6000, { redirect: "follow" });
    return res.status < 400 ? "ok" : "dead";
  } catch {
    return "timeout";
  }
}

// ---------------------------------------------------------------------------------------------
// careersBoard(company)
// What it does: looks up the company's PUBLIC job board on Greenhouse, Lever or Ashby (free, no key,
//   published by the company itself for job aggregators) and returns its open roles with dates.
// When to use: to CONFIRM a hiring signal for a company we already found (a second, first-party source).
// When NOT to use: for discovery (each board is one company), or for LinkedIn / any login-walled site.
// Returns: { provider, board_url, name_verified, jobs[] } or null if no board is found.
export type CareersBoard = {
  provider: "Greenhouse" | "Lever" | "Ashby";
  board_url: string;
  name_verified: boolean; // Greenhouse returns the company name; Lever/Ashby are matched by slug only
  jobs: { title: string; url: string; published_at: string }[];
};

function slugsFor(company: string): string[] {
  const base = company.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9 ]/g, "").trim();
  const words = base.split(/\s+/).filter(Boolean);
  const out = new Set([words.join(""), words.join("-")]);
  const core = words.filter((w) => !["inc", "ltd", "llc", "pvt", "private", "limited", "technologies", "technology", "labs", "hq"].includes(w));
  if (core.length) out.add(core.join(""));
  return [...out].filter((s) => s.length >= 3);
}

async function getJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetchWithTimeout(url, 7000);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function safeIso(raw: string | number | undefined): string | null {
  if (raw == null || raw === "") return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function boardsForSlug(slug: string, company: string): Promise<CareersBoard[]> {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const [gh, meta, lv, ab] = (await Promise.all([
    getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`),
    getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}`),
    getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`),
    getJson(`https://api.ashbyhq.com/posting-api/job-board/${slug}`),
  ])) as [
    { jobs?: { title: string; absolute_url: string; first_published?: string; updated_at?: string }[] } | null,
    { name?: string } | null,
    { text: string; hostedUrl: string; createdAt?: number }[] | null,
    { jobs?: { title: string; jobUrl: string; publishedAt?: string }[] } | null,
  ];
  const out: CareersBoard[] = [];
  if (gh?.jobs?.length) {
    const name = norm(meta?.name ?? "");
    const jobs = gh.jobs.flatMap((j) => {
      const iso = safeIso(j.first_published ?? j.updated_at);
      return iso && j.title && j.absolute_url ? [{ title: j.title.trim(), url: j.absolute_url, published_at: iso }] : [];
    });
    if (jobs.length) {
      out.push({
        provider: "Greenhouse",
        board_url: `https://boards.greenhouse.io/${slug}`,
        name_verified: !!name && (name.includes(norm(company)) || norm(company).includes(name)),
        jobs,
      });
    }
  }
  if (Array.isArray(lv) && lv.length) {
    const jobs = lv.flatMap((j) => {
      const iso = safeIso(j.createdAt);
      return iso && j.text && j.hostedUrl ? [{ title: j.text.trim(), url: j.hostedUrl, published_at: iso }] : [];
    });
    if (jobs.length) out.push({ provider: "Lever", board_url: `https://jobs.lever.co/${slug}`, name_verified: false, jobs });
  }
  if (ab?.jobs?.length) {
    const jobs = ab.jobs.flatMap((j) => {
      const iso = safeIso(j.publishedAt);
      return iso && j.title && j.jobUrl ? [{ title: j.title.trim(), url: j.jobUrl, published_at: iso }] : [];
    });
    if (jobs.length) out.push({ provider: "Ashby", board_url: `https://jobs.ashbyhq.com/${slug}`, name_verified: false, jobs });
  }
  return out;
}

export async function careersBoard(company: string): Promise<CareersBoard | null> {
  // All three providers in parallel; a company can have a stale board on one and its live board on
  // another, so keep the board with the most open roles. Job titles prefixed "Copy of" are template junk.
  for (const slug of slugsFor(company)) {
    const boards = await boardsForSlug(slug, company);
    for (const b of boards) b.jobs = b.jobs.filter((j) => !/^copy of /i.test(j.title));
    const best = boards.filter((b) => b.jobs.length).sort((a, b) => b.jobs.length - a.jobs.length)[0];
    if (best) return best;
  }
  return null;
}
