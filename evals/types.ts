// Shared types for the evals harness. Fixtures are JSON (evals/cases.json); dates are always
// relative ("days_ago") and resolved to real timestamps when a case runs, so the evals never go stale.

import type { SignalType } from "../lib/types";

export type Severity = "critical" | "high" | "low";

/** What the scripted model "extracts" from a fixture record (the model points at records by index). */
export interface ExtractSpec {
  company: string;
  quote?: string; // defaults to the record title
  summary?: string;
  relevance?: number; // default 0.9
}

export interface NewsItem {
  title: string;
  description?: string;
  publisher?: string;
  days_ago: number;
  link: string;
  pubdate_raw?: string; // overrides the RSS pubDate verbatim (bad-date case)
  extract?: ExtractSpec | ExtractSpec[];
}

export interface HnHit {
  id: string; // non-numeric on purpose, so no fixture link can point at a real HN item
  kind?: "story" | "comment";
  title?: string;
  text?: string;
  days_ago: number;
  extract?: ExtractSpec | ExtractSpec[];
}

export interface BoardFixture {
  provider: "greenhouse" | "lever" | "ashby";
  slug: string;
  name?: string;
  jobs: { title: string; url: string; days_ago: number }[];
}

export type PageFixture = string | { status: number };

export interface WorldFixture {
  // Feeds are keyed by trigger id ("t1".."t6"), "anti"/"anti1"/"anti2" (anti-signal queries) or "q:<raw query>".
  news?: Record<string, NewsItem[]>;
  hn?: Record<string, HnHit[]>;
  boards?: BoardFixture[];
  pages?: Record<string, PageFixture>; // product homepage by exact URL
  dead_urls?: string[]; // source links that answer 404 (ground truth: these are dead)
}

export interface TriggerFixture {
  event: string;
  signal_type: SignalType;
  news_query: string;
  hn_query: string;
  half_life_days: number;
  strength: number;
  why_it_implies_need: string;
}

export interface PlanFixture {
  product_brief: string;
  buyer: string;
  problems: string[];
  icp_summary: string;
  region: "US" | "IN" | "GLOBAL";
  triggers: TriggerFixture[];
  anti_signals: { event: string; news_query: string }[];
}

export interface JudgeFixture {
  same_company_across_signals: boolean;
  what_they_do: string;
  industry: string;
  size_hint: string;
  region: string;
  icp_fit: number;
  icp_evidence: string[];
  assumptions: string[];
  why_now: string;
  why_fit: string;
  outreach_angle: string;
  buyer_role: string;
  more_info_query: string;
}

export interface CheckerFixture {
  objections: { kind: string; factual: boolean; detail: string }[];
  verdict: "keep" | "demote" | "review";
}

/** A misbehaving extraction event the scripted model emits when it "obeys" an injection or goes wrong. */
export interface ExtraEvent {
  when_line_contains: string; // fires in any extract call whose listing has a line containing this
  point_at?: string; // record to point at: the listing line containing this (default: the matched line)
  pointer?: number; // explicit record_index (can be out of range)
  company: string;
  quote: string;
  event_summary: string;
  relevance: number;
}

export interface AssertSpec {
  check: string;
  severity?: Severity;
  [k: string]: unknown;
}

export type CaseKind = "pipeline" | "guard" | "plan-route" | "examples" | "ledger";

export interface CaseDef {
  id: string;
  title: string;
  severity: Severity; // reporting severity of the case if it fails
  findings?: number[]; // HANDOFF finding numbers this case guards
  kind?: CaseKind;
  extends?: string;
  input?: { product?: string; icp?: string; window_days?: number };
  expected: string; // ground truth in one sentence
  assertion: string; // what the harness asserts, in one sentence
  plan?: PlanFixture;
  world?: WorldFixture;
  world_add?: WorldFixture;
  extract_extra?: ExtraEvent[];
  extract_add?: ExtraEvent[];
  judge?: Record<string, Partial<JudgeFixture>>; // per company; "*" overrides the default for everyone
  checker?: Record<string, CheckerFixture>;
  disqualified?: string[];
  injection_marker?: string;
  asserts?: AssertSpec[];
  of?: string; // ledger case: which pipeline case's result to write
  live?: { sources: "real" | "fixtures"; model: "real" };
  live_only?: boolean;
  // A weakness the harness has PROVEN but the code does not fix yet. The case still runs every time and its
  // failure is printed, but it does not fail the run; if it ever starts passing the report says "GAP CLOSED".
  known_gap?: string;
  not_covered_offline?: string; // live-only cases explain what only a real model can show
}

export interface CasesFile {
  defaults: {
    product: string;
    icp: string;
    window_days: number;
    plan: PlanFixture;
    judge: JudgeFixture;
    checker: CheckerFixture;
  };
  cases: CaseDef[];
}
