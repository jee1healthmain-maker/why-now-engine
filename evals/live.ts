import { XMLParser } from "fast-xml-parser";
import type { Truth } from "./checks";
import { hnUrl } from "./world";

// Ground truth rebuilt from the raw source responses the harness recorded on the wire (it works for live
// runs, where there are no fixtures, and is cross-checked against the fixtures in every offline run).
// Text cleaning mirrors what the model was shown: tags stripped, whitespace collapsed, same length caps.

function clean(html: string, cap: number): string {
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

type R = { text: string; published_ms: number };

export function recordsFromRecording(recorded: { url: string; body: string }[]): Map<string, R> {
  const out = new Map<string, R>();
  const xml = new XMLParser({ ignoreAttributes: false });
  for (const { url, body } of recorded) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    try {
      if (u.hostname === "news.google.com") {
        let items = xml.parse(body)?.rss?.channel?.item ?? [];
        if (!Array.isArray(items)) items = [items];
        for (const it of items as Record<string, unknown>[]) {
          out.set(String(it.link), { text: clean(`${String(it.title ?? "")}. ${String(it.description ?? "")}`, 600), published_ms: Date.parse(String(it.pubDate ?? "")) });
        }
      } else if (u.hostname === "hn.algolia.com") {
        for (const h of (JSON.parse(body).hits ?? []) as Record<string, string>[]) {
          const title = h.title || h.story_title || "";
          out.set(hnUrl(h.objectID), { text: clean(`${title}. ${h.comment_text || h.story_text || ""}`, 700), published_ms: Date.parse(h.created_at) });
        }
      } else if (u.hostname === "boards-api.greenhouse.io" && u.pathname.endsWith("/jobs")) {
        for (const j of (JSON.parse(body).jobs ?? []) as { title: string; absolute_url: string; first_published?: string; updated_at: string }[]) {
          out.set(j.absolute_url, { text: j.title.trim(), published_ms: Date.parse(j.first_published ?? j.updated_at) });
        }
      } else if (u.hostname === "api.lever.co") {
        for (const j of JSON.parse(body) as { text: string; hostedUrl: string; createdAt: number }[]) out.set(j.hostedUrl, { text: j.text.trim(), published_ms: j.createdAt });
      } else if (u.hostname === "api.ashbyhq.com") {
        for (const j of (JSON.parse(body).jobs ?? []) as { title: string; jobUrl: string; publishedAt: string }[]) out.set(j.jobUrl, { text: j.title.trim(), published_ms: Date.parse(j.publishedAt) });
      }
    } catch {
      /* a malformed recorded body just yields no records */
    }
  }
  return out;
}

/** Live truth: records from the recording; links probed by the harness itself with a plain GET. */
export async function liveTruth(recorded: { url: string; body: string }[], signalUrls: string[], now: number, realFetch: typeof fetch): Promise<Truth> {
  const records = recordsFromRecording(recorded);
  const dead = new Map<string, boolean | "unknown">();
  await Promise.all(
    [...new Set(signalUrls)].map(async (u) => {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 8000);
        const res = await realFetch(u, { redirect: "follow", signal: ctl.signal, headers: { "User-Agent": "WhyNowEvals/0.1 (link verification)" } });
        clearTimeout(t);
        dead.set(u, res.status >= 400);
      } catch {
        dead.set(u, "unknown"); // a timeout is not proof of death; the pipeline's own timeout rule is a separate question (finding 4)
      }
    }),
  );
  return { records, isDead: (u) => dead.get(u) ?? "unknown", now };
}
