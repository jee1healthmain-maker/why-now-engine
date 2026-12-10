// State object (L6): every field is fixed before a run starts. Stages read and write these, nothing else.

export type SignalType =
  | "hiring"
  | "funding"
  | "leadership"
  | "expansion"
  | "launch"
  | "partnership"
  | "regulatory"
  | "discussion"
  | "pain"; // the prospect's own customers/users publicly complaining about a problem our product fixes

export const SIGNAL_TYPES: SignalType[] = [
  "hiring",
  "funding",
  "leadership",
  "expansion",
  "launch",
  "partnership",
  "regulatory",
  "discussion",
  "pain",
];

export interface Trigger {
  id: string;
  event: string; // what just happened at the company
  signal_type: SignalType;
  news_query: string; // Google News query
  hn_query: string; // Hacker News query ("" to skip)
  half_life_days: number; // how fast the signal goes stale
  strength: number; // 0-1, how strongly it implies need
  why_it_implies_need: string;
  enabled: boolean; // HITL: the SDR can switch a trigger off
}

export interface AntiSignal {
  event: string;
  news_query: string;
}

export interface Plan {
  product_brief: string;
  buyer: string;
  problems: string[];
  icp_summary: string;
  region: "US" | "IN" | "GLOBAL";
  triggers: Trigger[];
  anti_signals: AntiSignal[];
  product_source: "url" | "description" | "url+description";
}

// A raw record exactly as a source API returned it. The model never writes URLs or dates:
// it points at a record by index, and code attaches the URL and date from the record.
export interface SourceRecord {
  id: string;
  source: "google_news" | "hacker_news" | "careers_board";
  publisher: string;
  title: string;
  text: string;
  url: string;
  published_at: string; // ISO
}

export interface Signal {
  trigger_id: string;
  type: SignalType;
  event_summary: string;
  quote: string;
  quote_found: boolean; // HARD check: quote is a substring of the record text
  url: string;
  published_at: string;
  age_days: number;
  source: SourceRecord["source"];
  publisher: string;
  relevance: number; // 0-1, judged by the model
  strength: number; // from the trigger map
  half_life_days: number;
  link_status: "unchecked" | "ok" | "dead" | "timeout";
  // Why the quote check failed, set at extraction (optional: older results do not carry it).
  verify_fail?: "quote_not_found" | "outside_window";
}

// A signal that failed verification. Deliberately has NO url and NO quote, so no screen, CSV or
// ledger row can ever render it as a link or as evidence: only a count with reasons can be shown.
export interface DroppedSignal {
  type: SignalType;
  published_at: string;
  reason: "quote_not_found" | "outside_window" | "link_dead" | "link_unchecked";
}

export interface Checker {
  model: string;
  same_family_as_maker: boolean;
  objections: { kind: string; factual: boolean; detail: string }[];
  verdict: "keep" | "demote" | "review";
}

export type LeadStatus = "ranked" | "review" | "rejected";

export interface Lead {
  company: string;
  key: string; // normalised company name (dedupe key)
  signals: Signal[]; // VERIFIED signals only once a run finishes (quote found, date in window, link checked and not dead)
  dropped_signals?: DroppedSignal[]; // everything that failed verification, as a count with reasons (no links)
  anti_signals: { event: string; quote: string; url: string; published_at: string }[];
  what_they_do: string;
  icp_fit: number; // 0-1
  icp_evidence: string[];
  assumptions: string[];
  missing_fields: string[];
  fetch_count: number; // evidence-loop fetches (cap 2)
  why_now: string;
  why_fit: string;
  outreach_angle: string;
  priority: "act_today" | "this_week" | "watch" | null; // signal-to-action routing, derived in code for ranked leads
  buyer_role: string; // a ROLE to approach (e.g. "Head of Operations"), never a named person (DPDP/GDPR)
  checker: Checker | null;
  score: number; // 0-100, computed in code
  confidence: "high" | "medium" | "low";
  status: LeadStatus;
  reasons: string[]; // why rejected / why in review
}

export interface RunMetrics {
  stage_ms: { harvest: number; extract: number; verify: number; careers: number; judge: number; link_check: number; score: number };
  records_by_source: Record<string, number>;
  events_extracted: number; // events the extract model returned, before any check
  invalid_pointers: number; // events pointing at a record index that does not exist
  quote_mismatches: number; // valid pointer, quote is not in the record
  out_of_window: number; // quote is in the record but the record is older than the window
  quote_match_rate: number | null; // quote found in record / events with a valid pointer (null when none)
  companies: number;
  judged: number;
  careers_confirmed: number;
  evidence_fetches: number;
  links: { ok: number; dead: number; timeout: number };
  ranked: number;
  review: number;
  rejected: number;
}

export interface RunInput {
  product: string; // URL or description
  icp: string;
  window_days: number;
  plan: Plan;
}

export interface RunResult {
  run_id: string;
  started_at: string;
  finished_at: string;
  input: { product: string; icp: string; window_days: number };
  plan: Plan;
  leads: Lead[];
  sources_status: Record<string, string>;
  records_scanned: number;
  cost_usd: number;
  llm_calls: number;
  status: "done" | "capped" | "failed";
  notes: string[];
  metrics?: RunMetrics; // per-stage timings and counts (optional: results from older runs lack it)
}

export type RunEvent =
  | { type: "stage"; stage: string; msg: string }
  | { type: "cost"; usd: number; calls: number }
  | { type: "result"; result: RunResult }
  | { type: "error"; msg: string };

// Human-in-the-loop feedback recorded at the SDR checkpoints (company-level only, never personal data).
export type FeedbackKind = "lead" | "review" | "draft" | "outcome";
export type OutcomeDecision = "demo_booked" | "replied" | "no_reply";
export type FeedbackDecision = "accept" | "reject" | "approve" | OutcomeDecision;

export interface FeedbackEntry {
  recorded_at: string; // ISO
  run_id: string;
  company: string;
  kind: FeedbackKind;
  decision: FeedbackDecision;
  note?: string;
  draft?: string;
}
