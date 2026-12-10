import { appendFile, mkdir } from "fs/promises";
import path from "path";
import type { FeedbackEntry, RunResult } from "./types";

// Prediction ledger: every ranked lead is written down with a timestamp, so in 30 days we can
// check which predictions came true. That outcome data is what compounds (L4, Pocus slide).
// Locally it lives in whynow/data; on Vercel the filesystem is read-only except /tmp.
const DIR = process.env.VERCEL ? "/tmp" : path.join(process.cwd(), "data");

export async function writeLedger(r: RunResult) {
  try {
    await mkdir(DIR, { recursive: true });
    const due = new Date(Date.parse(r.finished_at) + 30 * 86400000).toISOString().slice(0, 10);
    const rows = r.leads
      .filter((l) => l.status === "ranked")
      .map((l) =>
        JSON.stringify({
          run_id: r.run_id,
          predicted_at: r.finished_at,
          check_on: due,
          product: r.plan.product_brief.slice(0, 120),
          company: l.company,
          score: l.score,
          confidence: l.confidence,
          // verified signals only (quote found, link not dead): a dropped signal is never written down as evidence
          signals: l.signals.filter((s) => s.quote_found && s.link_status !== "dead").map((s) => ({ type: s.type, url: s.url, date: s.published_at.slice(0, 10) })),
          outcome: null, // filled in by the SDR later: meeting | reply | no_response | not_a_fit
        }),
      );
    if (rows.length) await appendFile(path.join(DIR, "ledger.jsonl"), rows.join("\n") + "\n");
  } catch {
    // ledger is non-blocking: skip, never fail the run (retry table: no downstream demand)
  }
}

// Human checkpoint log: SDR accept/reject, review-queue decisions, approved drafts and day-30 outcomes.
// Stored alongside the prediction ledger (/tmp on Vercel, data/ locally). Company-level only.
export async function writeFeedback(entry: FeedbackEntry) {
  await mkdir(DIR, { recursive: true });
  await appendFile(path.join(DIR, "feedback.jsonl"), JSON.stringify(entry) + "\n");
}
