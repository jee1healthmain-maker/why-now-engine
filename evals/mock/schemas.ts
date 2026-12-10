import { z } from "zod";

// Mirrors of the pipeline's structured-output schemas (lib/pipeline.ts). The pipeline swallows model
// errors in several places (extract .catch, judge "Model step failed"), so the mock validates every
// scripted reply itself and records a harness error instead of letting a typo hide as a "pipeline" result.
export const PlanOut = z.object({
  product_brief: z.string(),
  buyer: z.string(),
  problems: z.array(z.string()),
  icp_summary: z.string(),
  region: z.enum(["US", "IN", "GLOBAL"]),
  triggers: z.array(
    z.object({
      event: z.string(),
      signal_type: z.string(),
      news_query: z.string(),
      hn_query: z.string(),
      half_life_days: z.number(),
      strength: z.number(),
      why_it_implies_need: z.string(),
    }),
  ),
  anti_signals: z.array(z.object({ event: z.string(), news_query: z.string() })),
});

export const ExtractOut = z.object({
  events: z.array(z.object({ record_index: z.number(), company: z.string(), event_summary: z.string(), quote: z.string(), relevance: z.number() })),
});

export const JudgeOut = z.object({
  same_company_across_signals: z.boolean(),
  what_they_do: z.string(),
  industry: z.string(),
  size_hint: z.string(),
  region: z.string(),
  icp_fit: z.number(),
  icp_evidence: z.array(z.string()),
  assumptions: z.array(z.string()),
  why_now: z.string(),
  why_fit: z.string(),
  outreach_angle: z.string(),
  buyer_role: z.string(),
  more_info_query: z.string(),
});

export const CheckerOut = z.object({
  objections: z.array(z.object({ kind: z.enum(["stale", "wrong_entity", "irrelevant_signal", "outside_icp", "other"]), factual: z.boolean(), detail: z.string() })),
  verdict: z.enum(["keep", "demote", "review"]),
});
