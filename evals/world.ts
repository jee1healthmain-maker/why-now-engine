import type { BoardFixture, ExtractSpec, HnHit, NewsItem, PageFixture, PlanFixture, WorldFixture } from "./types";

const DAY = 86400000;

export interface Rec {
  url: string;
  text: string; // plain text exactly as the source would carry it (the harness's ground truth)
  title: string;
  published_ms: number;
  source: "google_news" | "hacker_news" | "careers_board";
  extract: ExtractSpec[];
}

export interface World {
  now: number;
  newsByQuery: Map<string, NewsItem[]>;
  hnByQuery: Map<string, HnHit[]>;
  boards: BoardFixture[];
  pages: Map<string, PageFixture>;
  dead: Set<string>;
  records: Map<string, Rec>; // by URL
  hosts: Set<string>; // every host the fixtures mention
  extractables: { title: string; specs: ExtractSpec[] }[];
}

export const SOURCE_HOSTS = ["news.google.com", "hn.algolia.com", "boards-api.greenhouse.io", "api.lever.co", "api.ashbyhq.com"];

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function feedKey(key: string, plan: PlanFixture, kind: "news" | "hn"): string {
  const t = /^t(\d)$/.exec(key);
  if (t) {
    const trig = plan.triggers[Number(t[1]) - 1];
    if (!trig) throw new Error(`fixture key ${key} has no trigger in the plan`);
    return kind === "news" ? trig.news_query : trig.hn_query;
  }
  const a = /^anti(\d?)$/.exec(key);
  if (a) {
    const anti = plan.anti_signals[a[1] ? Number(a[1]) - 1 : 0];
    if (!anti) throw new Error(`fixture key ${key} has no anti-signal in the plan`);
    return anti.news_query;
  }
  if (key.startsWith("q:")) return key.slice(2);
  throw new Error(`unknown fixture feed key "${key}" (use t1.., anti, or q:<query>)`);
}

export function hnUrl(id: string) {
  return `https://news.ycombinator.com/item?id=${id}`;
}

export function resolveWorld(fix: WorldFixture, plan: PlanFixture, now: number): World {
  const w: World = {
    now,
    newsByQuery: new Map(),
    hnByQuery: new Map(),
    boards: fix.boards ?? [],
    pages: new Map(Object.entries(fix.pages ?? {})),
    dead: new Set(fix.dead_urls ?? []),
    records: new Map(),
    hosts: new Set(),
    extractables: [],
  };
  const addHost = (u: string) => {
    try {
      w.hosts.add(new URL(u).hostname);
    } catch {
      /* a malformed fixture URL has no host */
    }
  };
  const addRec = (r: Rec) => {
    if (w.records.has(r.url)) throw new Error(`fixture URL used twice: ${r.url}`);
    w.records.set(r.url, r);
    addHost(r.url);
    if (r.extract.length) w.extractables.push({ title: r.title, specs: r.extract });
  };

  for (const [k, items] of Object.entries(fix.news ?? {})) {
    const q = feedKey(k, plan, "news");
    w.newsByQuery.set(q, [...(w.newsByQuery.get(q) ?? []), ...items]);
    for (const it of items) {
      addRec({
        url: it.link,
        title: it.title,
        text: `${it.title}. ${it.description ?? ""}`,
        published_ms: it.pubdate_raw !== undefined ? NaN : now - it.days_ago * DAY,
        source: "google_news",
        extract: asArray(it.extract),
      });
    }
  }
  for (const [k, hits] of Object.entries(fix.hn ?? {})) {
    const q = feedKey(k, plan, "hn");
    w.hnByQuery.set(q, [...(w.hnByQuery.get(q) ?? []), ...hits]);
    for (const h of hits) {
      addRec({
        url: hnUrl(h.id),
        title: h.title ?? "",
        text: `${h.title ?? ""}. ${h.text ?? ""}`,
        published_ms: now - h.days_ago * DAY,
        source: "hacker_news",
        extract: asArray(h.extract),
      });
    }
  }
  for (const b of w.boards) {
    for (const j of b.jobs) {
      // Board jobs are records too, so link checks and ground-truth lookups find them.
      w.records.set(j.url, { url: j.url, title: j.title, text: j.title, published_ms: now - j.days_ago * DAY, source: "careers_board", extract: [] });
      addHost(j.url);
    }
  }
  for (const u of w.dead) addHost(u);
  for (const u of w.pages.keys()) addHost(u);
  return w;
}
