"use client";

import { useMemo, useState } from "react";
import { EXAMPLES } from "@/lib/examples";
import { scoreLead, RANK_THRESHOLD } from "@/lib/score";
import type { FeedbackDecision, FeedbackKind, Lead, OutcomeDecision, Plan, RunEvent, RunResult, SignalType } from "@/lib/types";
import { SIGNAL_TYPES } from "@/lib/types";

const TYPE_COLORS: Record<SignalType, string> = {
  hiring: "bg-blue-100 text-blue-800",
  funding: "bg-teal-100 text-teal-800",
  leadership: "bg-purple-100 text-purple-800",
  expansion: "bg-amber-100 text-amber-800",
  launch: "bg-pink-100 text-pink-800",
  partnership: "bg-cyan-100 text-cyan-800",
  regulatory: "bg-red-100 text-red-800",
  discussion: "bg-stone-200 text-stone-800",
  pain: "bg-orange-100 text-orange-800",
};

const PRIORITY = {
  act_today: { label: "Act today", cls: "bg-amber-500 text-amber-950" },
  this_week: { label: "This week", cls: "bg-teal-100 text-teal-800" },
  watch: { label: "Watch list", cls: "bg-stone-200 text-stone-700" },
} as const;

const OUTCOME_LABELS: Record<OutcomeDecision, string> = {
  demo_booked: "Demo booked",
  replied: "Replied",
  no_reply: "No reply",
};

function Badge({ type }: { type: SignalType }) {
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${TYPE_COLORS[type]}`}>{type}</span>;
}

function fmtDate(iso: string) {
  return iso.slice(0, 10);
}

function clampHalfLife(v: number) {
  return Math.max(7, Math.min(365, Math.round(Number.isFinite(v) ? v : 60)));
}

function clampStrength(v: number) {
  const n = Number.isFinite(v) ? v : 0.5;
  return Math.round(Math.max(0.1, Math.min(1, n)) * 100) / 100;
}

function wordCount(text: string) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

// Finding 1: only VERIFIED signals (quote found, link not dead) are ever shown, linked or exported. The server
// already keeps verified signals only; this filter is a second lock so an old or hand-edited result cannot leak one.
const isVerified = (s: Lead["signals"][number]) => s.quote_found && s.link_status !== "dead";

// Review and rejected rows link a source only when that signal is verified AND its link was checked and is ok.
const sourceOf = (l: Lead) => l.signals.find((s) => isVerified(s) && s.link_status === "ok");

const DROP_LABEL = { quote_not_found: "quote not found in source", outside_window: "outside the date window", link_dead: "source link dead", link_unchecked: "source link not checked" } as const;

/** Dropped signals are shown as a count with reasons, never as links or quotes. */
function dropSummary(lead: Lead): string | null {
  const d = lead.dropped_signals ?? [];
  if (!d.length) return null;
  const counts = new Map<string, number>();
  for (const x of d) counts.set(DROP_LABEL[x.reason], (counts.get(DROP_LABEL[x.reason]) ?? 0) + 1);
  return `${d.length} signal${d.length > 1 ? "s" : ""} dropped before ranking, not shown (${[...counts].map(([k, n]) => `${k}: ${n}`).join("; ")})`;
}

async function postFeedback(payload: {
  run_id: string;
  company: string;
  kind: FeedbackKind;
  decision: FeedbackDecision;
  note?: string;
  draft?: string;
}) {
  const res = await fetch("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not save feedback");
  return data;
}

export default function Home() {
  const [product, setProduct] = useState("");
  const [icp, setIcp] = useState("");
  const [windowDays, setWindowDays] = useState(90);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<{ stage: string; msg: string; t: number }[]>([]);
  const [cost, setCost] = useState({ usd: 0, calls: 0 });
  const [capUsd, setCapUsd] = useState<number>(1.5);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enabledTypes, setEnabledTypes] = useState<Set<SignalType>>(new Set(SIGNAL_TYPES));
  const [showRejected, setShowRejected] = useState(false);

  // Human checkpoint state (per lead key for the active run)
  const [leadDecisions, setLeadDecisions] = useState<Record<string, "accept" | "reject">>({});
  const [reviewDecisions, setReviewDecisions] = useState<Record<string, "accept" | "reject">>({});
  const [outcomes, setOutcomes] = useState<Record<string, OutcomeDecision>>({});
  const [editedDrafts, setEditedDrafts] = useState<Record<string, string>>({});

  async function makePlan() {
    setError(null);
    setPlan(null);
    setResult(null);
    setPlanning(true);
    try {
      const res = await fetch("/api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product, icp }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Planning failed");
      setPlan(data.plan);
      if (typeof data.cap_usd === "number" && Number.isFinite(data.cap_usd)) setCapUsd(data.cap_usd);
      setCost({ usd: data.cost_usd ?? 0, calls: 1 });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPlanning(false);
    }
  }

  async function run() {
    if (!plan) return;
    setError(null);
    setResult(null);
    setLog([]);
    setLeadDecisions({});
    setReviewDecisions({});
    setOutcomes({});
    setEditedDrafts({});
    setRunning(true);
    const t0 = Date.now();
    // Clamp edited trigger values before sending (server also enforces the same bounds).
    const cleanPlan: Plan = {
      ...plan,
      triggers: plan.triggers.map((t) => ({
        ...t,
        half_life_days: clampHalfLife(t.half_life_days),
        strength: clampStrength(t.strength),
      })),
    };
    setPlan(cleanPlan);
    try {
      const res = await fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product, icp, window_days: windowDays, plan: cleanPlan }) });
      if (!res.body) throw new Error("No response stream");
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as RunEvent;
          if (ev.type === "stage") setLog((l) => [...l, { stage: ev.stage, msg: ev.msg, t: (Date.now() - t0) / 1000 }]);
          if (ev.type === "cost") setCost({ usd: ev.usd, calls: ev.calls });
          if (ev.type === "result") {
            setResult(ev.result);
            setEnabledTypes(new Set(SIGNAL_TYPES));
          }
          if (ev.type === "error") setError(ev.msg);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  function updateTrigger(id: string, patch: Partial<Plan["triggers"][number]>) {
    if (!plan) return;
    setPlan({ ...plan, triggers: plan.triggers.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
  }

  // Client-side re-rank: the stacking power-up. Toggle signal types and watch the order change.
  const reranked = useMemo(() => {
    if (!result) return [];
    return result.leads
      .filter((l) => l.status === "ranked")
      .map((l) => ({ lead: l, b: scoreLead(l, enabledTypes), full: l.score }))
      .map((x) => ({ ...x, adj: Math.round(x.b.score * (x.lead.score / Math.max(1, scoreLead(x.lead).score))) }))
      .sort((a, b) => b.adj - a.adj);
  }, [result, enabledTypes]);

  const fullOrder = useMemo(() => (result ? result.leads.filter((l) => l.status === "ranked").map((l) => l.key) : []), [result]);
  const typesPresent = useMemo(() => {
    const s = new Set<SignalType>();
    result?.leads.filter((l) => l.status === "ranked").forEach((l) => l.signals.forEach((x) => s.add(x.type)));
    return SIGNAL_TYPES.filter((t) => s.has(t));
  }, [result]);

  // Human checkpoint metrics: qualification rate (% of ranked leads accepted) and disagreement score (% of top 5 rejected).
  const top5 = reranked.slice(0, 5);
  const top5Rejected = top5.filter(({ lead }) => leadDecisions[lead.key] === "reject").length;
  const disagreementPct = top5.length ? Math.round((top5Rejected / top5.length) * 100) : null;
  const killCriterionTripped = top5.length > 0 && top5Rejected / top5.length > 0.5;

  const rankedAccepted = reranked.filter(({ lead }) => leadDecisions[lead.key] === "accept").length;
  const rankedReviewed = reranked.filter(({ lead }) => leadDecisions[lead.key] != null).length;
  const qualificationPct = reranked.length ? Math.round((rankedAccepted / reranked.length) * 100) : null;

  const outcomeList = reranked.map(({ lead }) => outcomes[lead.key]).filter((o): o is OutcomeDecision => Boolean(o));
  const demosBooked = outcomeList.filter((o) => o === "demo_booked").length;

  function exportCsv() {
    if (!result) return;
    const rows = [["rank", "company", "score", "priority", "confidence", "sdr_decision", "outcome", "why_now", "signal_type", "signal_date", "source_url", "quote", "buyer_role", "outreach_draft"]];
    reranked.forEach(({ lead, b, adj }, i) => {
      const s = b.usedSignals[0] ?? lead.signals.find(isVerified); // verified signals only; never a dropped one
      const draft = editedDrafts[lead.key] ?? lead.outreach_angle;
      rows.push([
        String(i + 1),
        lead.company,
        String(adj),
        lead.priority ?? "",
        lead.confidence,
        leadDecisions[lead.key] ?? "",
        outcomes[lead.key] ?? "",
        lead.why_now,
        s?.type ?? "",
        s ? fmtDate(s.published_at) : "",
        s?.url ?? "",
        s?.quote ?? "",
        lead.buyer_role,
        draft,
      ]);
    });
    const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `${result.run_id}.csv`;
    a.click();
  }

  const review = result?.leads.filter((l) => l.status === "review") ?? [];
  const rejected = result?.leads.filter((l) => l.status === "rejected") ?? [];

  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-8">
      <header className="relative mb-8 overflow-hidden rounded-3xl bg-gradient-to-br from-slate-900 via-teal-900 to-teal-700 p-8 text-white shadow-xl ring-1 ring-teal-900/20">
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-amber-400/20 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-32 left-1/3 h-72 w-72 rounded-full bg-teal-300/20 blur-3xl" />
        <div className="relative flex flex-wrap items-start justify-between gap-6">
          <div className="max-w-2xl">
            <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-xs font-medium tracking-wide text-teal-50 backdrop-blur">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" /> Live signal engine · public data only
            </div>
            <h1 className="text-5xl font-semibold tracking-tight">
              ka<span className="relative inline-block">ı<span className="absolute left-1/2 top-[0.12em] h-[0.2em] w-[0.2em] -translate-x-1/2 rounded-full bg-amber-400" /></span>ro
            </h1>
            <div className="mt-1 text-xs uppercase tracking-[0.25em] text-teal-200">Why-now signal engine</div>
            <p className="mt-4 text-lg leading-relaxed text-teal-50">Job titles tell you who <em>could</em> buy. Signals tell you who needs it <em className="text-amber-300 not-italic font-semibold">now</em>, with receipts.</p>
            <p className="mt-2 text-sm text-teal-100/80">Paste a product and an ICP. Kairo maps the buying triggers, scans dated public sources, verifies every quote in code, and ranks the accounts most likely to buy in the next 30 days (a prediction, never a promise).</p>
          </div>
          <div className="rounded-2xl border border-white/15 bg-white/10 px-4 py-3 text-right text-sm shadow-lg backdrop-blur">
            <div className="text-teal-100">Run cost</div>
            <div className="font-mono text-2xl tabular-nums">${cost.usd.toFixed(3)}</div>
            <div className="text-xs text-teal-100/80">{cost.calls} model calls · cap ${capUsd.toFixed(2)}</div>
          </div>
        </div>
        <div className="relative mt-7 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ["~30s", "per full run"],
            ["≈ $0.02", "cost per run"],
            ["8", "scoring variables, 6 set by code"],
            ["0", "made-up links: code attaches every URL"],
          ].map(([v, l]) => (
            <div key={l} className="rounded-xl border border-white/10 bg-white/5 px-4 py-3 backdrop-blur">
              <div className="text-2xl font-semibold tabular-nums text-amber-300">{v}</div>
              <div className="text-xs text-teal-100/90">{l}</div>
            </div>
          ))}
        </div>
      </header>

      {/* how it works */}
      <section className="mb-8 grid gap-3 md:grid-cols-5">
        {[
          ["01", "Understand", "Reads the product and lists the problems it solves."],
          ["02", "Trigger map", "Events that mean “needs it now”. You edit and approve."],
          ["03", "Harvest", "Google News, Hacker News and company careers boards."],
          ["04", "Verify", "Quote in source, date in window, link live. Checked in code."],
          ["05", "Rank", "Deterministic score, skeptic checker, human review queue."],
        ].map(([n, t, d]) => (
          <div key={n} className="group rounded-2xl border border-stone-200 bg-white/80 p-4 shadow-sm backdrop-blur transition hover:-translate-y-0.5 hover:border-teal-300 hover:shadow-md">
            <div className="font-mono text-xs text-amber-600">{n}</div>
            <div className="mt-1 font-semibold text-slate-900 group-hover:text-teal-800">{t}</div>
            <div className="mt-1 text-xs leading-relaxed text-stone-600">{d}</div>
          </div>
        ))}
      </section>

      {/* STEP 1: input */}
      <section className="mb-6 rounded-2xl border border-stone-200 bg-white p-6 shadow-sm ring-1 ring-black/[0.02]">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">1 · Product and ICP</h2>
          <div className="flex flex-wrap gap-2">
            {EXAMPLES.map((ex) => (
              <button key={ex.label} className="rounded-full border border-stone-300 px-3 py-1 text-xs hover:bg-stone-100" onClick={() => { setProduct(ex.product); setIcp(ex.icp); }}>
                {ex.label}
              </button>
            ))}
          </div>
        </div>
        <label className="mb-1 block text-sm text-stone-600">Product URL or description</label>
        <textarea className="mb-3 w-full rounded-lg border border-stone-300 p-3 text-sm" rows={3} value={product} onChange={(e) => setProduct(e.target.value)} placeholder="https://yourproduct.com, or one paragraph on what it does and for whom" />
        <label className="mb-1 block text-sm text-stone-600">Ideal customer profile</label>
        <input className="mb-3 w-full rounded-lg border border-stone-300 p-3 text-sm" value={icp} onChange={(e) => setIcp(e.target.value)} placeholder="Industry, size, region, who buys" />
        <div className="flex items-center gap-3">
          <label className="text-sm text-stone-600">Signal window</label>
          <select className="rounded border border-stone-300 px-2 py-1 text-sm" value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value))}>
            {[30, 60, 90, 180].map((d) => <option key={d} value={d}>last {d} days</option>)}
          </select>
          <button className="ml-auto rounded-lg bg-teal-700 hover:bg-teal-800 px-4 py-2 text-sm font-medium text-white disabled:opacity-40" disabled={planning || running || !product || !icp} onClick={makePlan}>
            {planning ? "Reading the product…" : "Build trigger map"}
          </button>
        </div>
      </section>

      {error && <div className="mb-6 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</div>}

      {/* STEP 2: trigger map (human in the loop) */}
      {plan && (
        <section className="mb-6 rounded-2xl border border-stone-200 bg-white p-6 shadow-sm ring-1 ring-black/[0.02]">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-semibold">2 · Trigger map <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-xs font-normal text-amber-800">checkpoint 1: edit queries, half-life, strength or toggle triggers, then approve</span></h2>
            <span className="text-xs text-stone-500">product read from: {plan.product_source} · region: {plan.region}</span>
          </div>
          <p className="mb-1 text-sm"><span className="text-stone-500">Product:</span> {plan.product_brief}</p>
          <p className="mb-1 text-sm"><span className="text-stone-500">Buyer:</span> {plan.buyer}</p>
          <p className="mb-3 text-sm"><span className="text-stone-500">Problems it solves:</span> {plan.problems.join(" · ")}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-stone-500">
                <tr>
                  <th className="p-1">Use</th>
                  <th className="p-1">What just happened</th>
                  <th className="p-1">Type</th>
                  <th className="p-1">News query</th>
                  <th className="p-1">HN query</th>
                  <th className="p-1">Half-life (7–365d)</th>
                  <th className="p-1">Strength (0.1–1)</th>
                  <th className="p-1">Why it implies need</th>
                </tr>
              </thead>
              <tbody>
                {plan.triggers.map((t) => (
                  <tr key={t.id} className={`border-t border-stone-200 align-top ${t.enabled ? "" : "opacity-40"}`}>
                    <td className="p-1"><input type="checkbox" checked={t.enabled} onChange={(e) => updateTrigger(t.id, { enabled: e.target.checked })} /></td>
                    <td className="p-1 font-medium">{t.event}</td>
                    <td className="p-1"><Badge type={t.signal_type} /></td>
                    <td className="p-1"><input className="w-48 rounded border border-stone-300 px-2 py-1 font-mono text-xs" value={t.news_query} onChange={(e) => updateTrigger(t.id, { news_query: e.target.value })} /></td>
                    <td className="p-1"><input className="w-36 rounded border border-stone-300 px-2 py-1 font-mono text-xs" value={t.hn_query} placeholder="(skip HN)" onChange={(e) => updateTrigger(t.id, { hn_query: e.target.value })} /></td>
                    <td className="p-1">
                      <input
                        type="number"
                        min={7}
                        max={365}
                        step={1}
                        className="w-16 rounded border border-stone-300 px-1.5 py-1 font-mono text-xs"
                        value={t.half_life_days}
                        onChange={(e) => updateTrigger(t.id, { half_life_days: Number(e.target.value) })}
                        onBlur={(e) => updateTrigger(t.id, { half_life_days: clampHalfLife(Number(e.target.value)) })}
                      />
                    </td>
                    <td className="p-1">
                      <input
                        type="number"
                        min={0.1}
                        max={1}
                        step={0.05}
                        className="w-16 rounded border border-stone-300 px-1.5 py-1 font-mono text-xs"
                        value={t.strength}
                        onChange={(e) => updateTrigger(t.id, { strength: Number(e.target.value) })}
                        onBlur={(e) => updateTrigger(t.id, { strength: clampStrength(Number(e.target.value)) })}
                      />
                    </td>
                    <td className="p-1 text-xs text-stone-600">{t.why_it_implies_need}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {plan.anti_signals.length > 0 && (
            <p className="mt-3 text-xs text-stone-600"><span className="font-medium text-red-700">Anti-signals (disqualify):</span> {plan.anti_signals.map((a) => a.event).join(" · ")}</p>
          )}
          <div className="mt-4 flex justify-end">
            <button className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-40" disabled={running || !plan.triggers.some((t) => t.enabled)} onClick={run}>
              {running ? "Hunting…" : "Approve and find accounts"}
            </button>
          </div>
        </section>
      )}

      {/* live progress */}
      {(running || log.length > 0) && (
        <section className="mb-6 rounded-2xl border border-slate-800 bg-slate-950 p-5 font-mono text-xs text-stone-200 shadow-lg">
          {log.map((l, i) => (
            <div key={i}><span className="text-stone-500">{l.t.toFixed(1)}s</span> <span className="text-teal-400">[{l.stage}]</span> {l.msg}</div>
          ))}
          {running && <div className="animate-pulse text-stone-400">working…</div>}
        </section>
      )}

      {/* results */}
      {result && (
        <section className="mb-10">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <div className="mb-2 grid w-full grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-2xl border border-teal-200 bg-gradient-to-br from-teal-50 to-white p-4 shadow-sm">
                <div className="text-4xl font-semibold tabular-nums text-teal-800">{reranked.length}</div>
                <div className="text-sm font-medium text-teal-900">ranked</div>
                <div className="text-xs text-stone-500">cleared every check · prediction for next 30 days</div>
              </div>
              <div className="rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50 to-white p-4 shadow-sm">
                <div className="text-4xl font-semibold tabular-nums text-amber-700">{review.length}</div>
                <div className="text-sm font-medium text-amber-900">in human review</div>
                <div className="text-xs text-stone-500">ambiguous: routed to you, never force-classified</div>
              </div>
              <div className="rounded-2xl border border-stone-200 bg-gradient-to-br from-stone-100 to-white p-4 shadow-sm">
                <div className="text-4xl font-semibold tabular-nums text-stone-700">{rejected.length}</div>
                <div className="text-sm font-medium text-stone-800">rejected, with reasons</div>
                <div className="text-xs text-stone-500">shown so you can audit what was filtered out</div>
              </div>
            </div>
            {reranked.length > 0 && (
              <>
                <span className="rounded border border-teal-200 bg-teal-50 px-2 py-1 text-xs font-medium text-teal-900" title="Share of ranked leads accepted by the SDR">
                  Qualification rate: {rankedReviewed > 0 ? `${qualificationPct}% (${rankedAccepted}/${reranked.length})` : `— (0/${reranked.length} reviewed)`}
                </span>
                <span
                  className={`rounded border px-2 py-1 text-xs font-medium ${killCriterionTripped ? "border-red-300 bg-red-100 text-red-900" : "border-stone-300 bg-white text-stone-800"}`}
                  title="Share of top 5 ranked leads rejected by the SDR (kill criterion: >50%)"
                >
                  Disagreement (top {top5.length}): {disagreementPct}% ({top5Rejected}/{top5.length} rejected)
                </span>
              </>
            )}
            {outcomeList.length > 0 && (
              <span className="rounded border border-teal-200 bg-teal-50 px-2 py-1 text-xs font-medium text-teal-900">
                Day-30 outcomes: {demosBooked}/{outcomeList.length} demos ({Math.round((demosBooked / outcomeList.length) * 100)}%)
              </span>
            )}
            <span className="text-stone-500">{result.records_scanned} dated records scanned · {((Date.parse(result.finished_at) - Date.parse(result.started_at)) / 1000).toFixed(0)}s · ${result.cost_usd.toFixed(3)}</span>
            <button className="ml-auto rounded border border-stone-300 bg-white px-3 py-1 text-xs hover:bg-stone-100" onClick={exportCsv}>Export CSV</button>
          </div>
          {killCriterionTripped && (
            <p className="mb-3 rounded-lg border border-red-300 bg-red-50 p-2.5 text-sm text-red-900">
              Kill criterion triggered: SDR rejected more than 50% of the top {top5.length} leads ({top5Rejected}/{top5.length}). Adjust the trigger map or ICP before scaling outreach.
            </p>
          )}
          {Object.entries(result.sources_status).some(([, v]) => v !== "ok") && (
            <p className="mb-2 text-xs text-amber-700">Sources: {Object.entries(result.sources_status).map(([k, v]) => `${k}: ${v}`).join(" · ")}</p>
          )}
          {result.notes.map((n, i) => <p key={i} className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">{n}</p>)}

          {typesPresent.length > 1 && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-stone-300 bg-white p-3 text-sm">
              <span className="font-medium">Signal stacking:</span>
              <span className="text-stone-500">switch signal types off to see how the ranking changes</span>
              {typesPresent.map((t) => (
                <label key={t} className="flex items-center gap-1">
                  <input type="checkbox" checked={enabledTypes.has(t)} onChange={(e) => { const s = new Set(enabledTypes); if (e.target.checked) s.add(t); else s.delete(t); setEnabledTypes(s); }} />
                  <Badge type={t} />
                </label>
              ))}
            </div>
          )}

          <div className="space-y-4">
            {reranked.map(({ lead, b, adj }, i) => (
              <LeadCard
                key={lead.key}
                runId={result.run_id}
                lead={lead}
                rank={i + 1}
                shownScore={adj}
                moved={fullOrder.indexOf(lead.key) - i}
                breakdown={b}
                decision={leadDecisions[lead.key]}
                outcome={outcomes[lead.key]}
                onDecision={(d) => setLeadDecisions((prev) => ({ ...prev, [lead.key]: d }))}
                onOutcome={(o) => setOutcomes((prev) => ({ ...prev, [lead.key]: o }))}
                onDraftChange={(text) => setEditedDrafts((prev) => ({ ...prev, [lead.key]: text }))}
              />
            ))}
          </div>

          {review.length > 0 && (
            <div className="mt-6">
              <h3 className="mb-1 font-semibold">Human review queue <span className="text-sm font-normal text-stone-500">(checkpoint 2: ambiguous cases are routed, never force-classified)</span></h3>
              <p className="mb-2 text-xs text-stone-500">Decisions are saved to <code className="font-mono">data/feedback.jsonl</code>. Company-level notes only — do not enter personal names, emails, or phone numbers.</p>
              {review.map((l) => (
                <ReviewItem
                  key={l.key}
                  runId={result.run_id}
                  lead={l}
                  decision={reviewDecisions[l.key]}
                  onDecision={(d) => setReviewDecisions((prev) => ({ ...prev, [l.key]: d }))}
                />
              ))}
            </div>
          )}

          <div className="mt-6">
            <button className="text-sm font-semibold underline" onClick={() => setShowRejected(!showRejected)}>{showRejected ? "Hide" : "Show"} rejected companies ({rejected.length}) and why</button>
            {showRejected && (
              <table className="mt-2 w-full bg-white text-xs">
                <tbody>
                  {rejected.map((l) => (
                    <tr key={l.key} className="border-t border-stone-200 align-top">
                      <td className="p-1 font-medium">{l.company}</td>
                      <td className="p-1 text-stone-600">{l.reasons.join(" · ") || "Not judged"}</td>
                      <td className="p-1">{sourceOf(l) && <a className="text-teal-700 underline" href={sourceOf(l)!.url} target="_blank" rel="noreferrer">source</a>}{dropSummary(l) && <div className="text-stone-500">{dropSummary(l)}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <footer className="mt-8 border-t border-stone-300 pt-3 text-xs text-stone-500">
            Scores are predictions of buying likelihood in the next ~30 days, not confirmed intent. Every shown signal links to a public, dated source; the quote is checked against that source in code. Outreach is a draft for human review and is never sent. Known limitation: the checker model ({result.leads.find((l) => l.checker)?.checker?.model ?? "n/a"}) is from the same model family as the maker. Ranked leads are written to a prediction ledger and SDR feedback to <code className="font-mono">data/feedback.jsonl</code> for a 30-day check.
          </footer>
        </section>
      )}
      <div className="mt-12 grid gap-3 border-t border-stone-200 pt-6 text-xs text-stone-500 md:grid-cols-4">
        {[
          ["AI reads, code decides", "The model never writes a URL or a date; code attaches and verifies them."],
          ["Human in the loop", "You approve the trigger map, own the review queue and approve every draft."],
          ["Public data only", "News, Hacker News and public careers boards. No LinkedIn, no logins, no personal data."],
          ["Never sent", "Outreach is a draft for a person to edit. Scores are predictions, not confirmed intent."],
        ].map(([t, d]) => (
          <div key={t}>
            <div className="mb-1 font-semibold text-slate-700"><span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-500 align-middle" />{t}</div>
            <div className="leading-relaxed">{d}</div>
          </div>
        ))}
      </div>
    </main>
  );
}

function ReviewItem({
  runId,
  lead,
  decision,
  onDecision,
}: {
  runId: string;
  lead: Lead;
  decision?: "accept" | "reject";
  onDecision: (d: "accept" | "reject") => void;
}) {
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function decide(d: "accept" | "reject") {
    setSaving(true);
    setErr(null);
    setSavedMsg(null);
    try {
      await postFeedback({ run_id: runId, company: lead.company, kind: "review", decision: d, note: note.trim() || undefined });
      onDecision(d);
      setSavedMsg(d === "accept" ? "Accepted as lead (saved)" : "Rejected (saved)");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`mb-2 rounded-lg border p-3 text-sm ${decision === "accept" ? "border-teal-300 bg-teal-50" : decision === "reject" ? "border-stone-300 bg-stone-100" : "border-amber-300 bg-amber-50"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{lead.company}</span>
        <span>· {lead.reasons.join(" · ")}</span>
        {sourceOf(lead) && <a className="text-xs text-teal-700 underline" href={sourceOf(lead)!.url} target="_blank" rel="noreferrer">source ↗</a>}
        {dropSummary(lead) && <span className="text-xs text-stone-500">{dropSummary(lead)}</span>}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className="min-w-56 flex-1 rounded border border-stone-300 bg-white px-2 py-1 text-xs"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Optional note (company-level only — no personal data)"
        />
        <button
          className={`rounded px-2.5 py-1 text-xs font-medium disabled:opacity-40 ${decision === "accept" ? "bg-teal-700 text-white" : "border border-teal-700 bg-white text-teal-800 hover:bg-teal-50"}`}
          disabled={saving}
          onClick={() => decide("accept")}
        >
          Accept as lead
        </button>
        <button
          className={`rounded px-2.5 py-1 text-xs font-medium disabled:opacity-40 ${decision === "reject" ? "bg-stone-800 text-white" : "border border-stone-400 bg-white text-stone-700 hover:bg-stone-100"}`}
          disabled={saving}
          onClick={() => decide("reject")}
        >
          Reject
        </button>
        {savedMsg && <span className="text-xs text-teal-800">{savedMsg}</span>}
        {err && <span className="text-xs text-red-700">{err}</span>}
      </div>
    </div>
  );
}

function LeadCard({
  runId,
  lead,
  rank,
  shownScore,
  moved,
  breakdown,
  decision,
  outcome,
  onDecision,
  onOutcome,
  onDraftChange,
}: {
  runId: string;
  lead: Lead;
  rank: number;
  shownScore: number;
  moved: number;
  breakdown: ReturnType<typeof scoreLead>;
  decision?: "accept" | "reject";
  outcome?: OutcomeDecision;
  onDecision: (d: "accept" | "reject") => void;
  onOutcome: (o: OutcomeDecision) => void;
  onDraftChange: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [draftText, setDraftText] = useState(lead.outreach_angle);
  const [draftApproved, setDraftApproved] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftErr, setDraftErr] = useState<string | null>(null);

  const [leadNote, setLeadNote] = useState("");
  const [leadSaving, setLeadSaving] = useState(false);
  const [leadSavedMsg, setLeadSavedMsg] = useState<string | null>(null);
  const [leadErr, setLeadErr] = useState<string | null>(null);

  const [outcomeSaving, setOutcomeSaving] = useState(false);
  const [outcomeSavedMsg, setOutcomeSavedMsg] = useState<string | null>(null);
  const [outcomeErr, setOutcomeErr] = useState<string | null>(null);

  const conf = { high: "bg-teal-100 text-teal-800", medium: "bg-amber-100 text-amber-800", low: "bg-stone-200 text-stone-700" }[lead.confidence];
  const words = wordCount(draftText);

  async function saveLeadDecision(d: "accept" | "reject") {
    setLeadSaving(true);
    setLeadErr(null);
    setLeadSavedMsg(null);
    try {
      await postFeedback({ run_id: runId, company: lead.company, kind: "lead", decision: d, note: leadNote.trim() || undefined });
      onDecision(d);
      setLeadSavedMsg(d === "accept" ? "Accepted (saved)" : "Rejected (saved)");
    } catch (e) {
      setLeadErr((e as Error).message);
    } finally {
      setLeadSaving(false);
    }
  }

  async function approveDraft() {
    setDraftSaving(true);
    setDraftErr(null);
    try {
      await postFeedback({ run_id: runId, company: lead.company, kind: "draft", decision: "approve", draft: draftText });
      setDraftApproved(true);
    } catch (e) {
      setDraftErr((e as Error).message);
    } finally {
      setDraftSaving(false);
    }
  }

  async function saveOutcome(o: OutcomeDecision) {
    setOutcomeSaving(true);
    setOutcomeErr(null);
    setOutcomeSavedMsg(null);
    try {
      await postFeedback({ run_id: runId, company: lead.company, kind: "outcome", decision: o });
      onOutcome(o);
      setOutcomeSavedMsg(`${OUTCOME_LABELS[o]} (saved)`);
    } catch (e) {
      setOutcomeErr((e as Error).message);
    } finally {
      setOutcomeSaving(false);
    }
  }

  return (
    <article className={`rounded-2xl border bg-white p-6 shadow-sm transition hover:shadow-lg ${decision === "reject" ? "border-red-200 opacity-75" : decision === "accept" ? "border-teal-300" : "border-stone-300"}`}>
      <div className="flex items-start gap-4">
        <div className="w-10 text-2xl font-semibold text-stone-400">#{rank}</div>
        <div className="flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-semibold">{lead.company}</h3>
            {lead.priority && <span className={`rounded px-2 py-0.5 text-xs font-semibold ${PRIORITY[lead.priority].cls}`}>{PRIORITY[lead.priority].label}</span>}
            <span className={`rounded px-2 py-0.5 text-xs ${conf}`}>{lead.confidence} confidence</span>
            {decision && (
              <span className={`rounded px-2 py-0.5 text-xs font-medium ${decision === "accept" ? "bg-teal-700 text-white" : "bg-red-700 text-white"}`}>
                SDR {decision === "accept" ? "accepted" : "rejected"}
              </span>
            )}
            {moved !== 0 && <span className={`text-xs ${moved > 0 ? "text-teal-700" : "text-red-700"}`}>{moved > 0 ? `▲${moved}` : `▼${-moved}`} vs all signals</span>}
          </div>
          <p className="text-sm text-stone-600">{lead.what_they_do}</p>
          <p className="mt-2 text-sm"><span className="font-medium">Why now:</span> {lead.why_now}</p>
          <p className="text-sm"><span className="font-medium">Why fit:</span> {lead.why_fit}</p>
        </div>
        <div className="text-right">
          <div className={`font-mono text-3xl tabular-nums ${lead.priority === "act_today" ? "text-amber-500" : shownScore >= RANK_THRESHOLD ? "text-teal-800" : "text-stone-400"}`}>{shownScore}</div>
          <div className="text-[11px] text-stone-500">likely in 30d (prediction)</div>
        </div>
      </div>

      {/* SDR accept / reject checkpoint */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 bg-stone-50 p-2.5 text-xs">
        <span className="font-semibold text-stone-700">SDR verdict:</span>
        <button
          className={`rounded px-2.5 py-1 font-medium disabled:opacity-40 ${decision === "accept" ? "bg-teal-700 text-white" : "border border-teal-700 bg-white text-teal-800 hover:bg-teal-50"}`}
          disabled={leadSaving}
          onClick={() => saveLeadDecision("accept")}
        >
          Accept
        </button>
        <button
          className={`rounded px-2.5 py-1 font-medium disabled:opacity-40 ${decision === "reject" ? "bg-red-700 text-white" : "border border-red-400 bg-white text-red-800 hover:bg-red-50"}`}
          disabled={leadSaving}
          onClick={() => saveLeadDecision("reject")}
        >
          Reject
        </button>
        <input
          className="min-w-52 flex-1 rounded border border-stone-300 bg-white px-2 py-1 text-xs"
          value={leadNote}
          onChange={(e) => setLeadNote(e.target.value)}
          placeholder="Optional reason (company-level only — no personal data)"
        />
        {leadSavedMsg && <span className="text-teal-800">{leadSavedMsg}</span>}
        {leadErr && <span className="text-red-700">{leadErr}</span>}
      </div>

      <div className="mt-4 space-y-2">
        {lead.signals.filter(isVerified).map((s, i) => (
          <div key={i} className={`rounded-lg border p-2 text-sm ${breakdown.usedSignals.includes(s) ? "border-stone-200" : "border-dashed border-stone-200 opacity-40"}`}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
              <Badge type={s.type} />
              <span className="font-mono">{fmtDate(s.published_at)}</span>
              <span>{s.age_days}d ago · half-life {s.half_life_days}d</span>
              <span>· {s.publisher}</span>
              <span className={s.quote_found ? "text-green-700" : "text-red-700"}>{s.quote_found ? "✓ quote found in source" : "✗ quote not found"}</span>
              <span className={s.link_status === "ok" ? "text-green-700" : s.link_status === "dead" ? "text-red-700" : "text-stone-500"}>link {s.link_status}</span>
              <a className="text-teal-700 underline" href={s.url} target="_blank" rel="noreferrer">source ↗</a>
            </div>
            <div className="mt-1">{s.event_summary}</div>
            <div className="mt-1 border-l-2 border-stone-300 pl-2 text-stone-600 italic">“{s.quote}”</div>
          </div>
        ))}
      </div>

      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div>
          <h4 className="mb-1 text-xs font-semibold uppercase text-teal-800">Evidence (cited)</h4>
          <ul className="list-disc pl-4 text-sm">{lead.icp_evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>
        <div>
          <h4 className="mb-1 text-xs font-semibold uppercase text-amber-800">Assumptions (not cited)</h4>
          <ul className="list-disc pl-4 text-sm text-stone-600">{lead.assumptions.length ? lead.assumptions.map((e, i) => <li key={i}>{e}</li>) : <li>None stated</li>}</ul>
        </div>
      </div>

      {dropSummary(lead) && <p className="mt-2 text-xs text-stone-500">{dropSummary(lead)}</p>}

      <div className="mt-3 rounded bg-stone-50 p-2 font-mono text-[11px] text-stone-600">
        score = 100 × fit factor {breakdown.fitFactor.toFixed(2)} (ICP fit {lead.icp_fit.toFixed(2)}) × (1 − e^(−intent/0.6)) · intent = Σ strength × relevance × 0.5^(age/half-life) = {(breakdown.intent / breakdown.stackBonus).toFixed(2)} × stacking bonus {breakdown.stackBonus.toFixed(2)} ({breakdown.distinctTypes} signal types)
        {lead.fetch_count > 0 && <> · evidence loop fetched {lead.fetch_count} extra source{lead.fetch_count > 1 ? "s" : ""}</>}
      </div>

      {lead.checker && (
        <div className="mt-3 text-sm">
          <span className="font-medium">Checker ({lead.checker.verdict}):</span>{" "}
          {lead.checker.objections.length ? lead.checker.objections.map((o, i) => <span key={i} className="mr-2 text-stone-600">[{o.kind}{o.factual ? ", factual" : ""}] {o.detail}</span>) : <span className="text-stone-600">no objections</span>}
        </div>
      )}

      {/* Checkpoint 3: editable outreach draft with approve + copy (never sent) */}
      <div className="mt-3 rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-teal-900">
          <span className="font-semibold">
            Checkpoint 3 · Outreach draft{lead.buyer_role ? ` · approach: ${lead.buyer_role} (role, not a person)` : ""} · never auto-sent
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <span className={words > 80 ? "font-medium text-amber-700" : "text-teal-700"}>{words} words{words > 80 ? " (>80)" : ""}</span>
            {draftText !== lead.outreach_angle && (
              <button
                className="rounded border border-teal-300 bg-white px-2 py-0.5 text-teal-800 hover:bg-teal-100"
                onClick={() => {
                  setDraftText(lead.outreach_angle);
                  onDraftChange(lead.outreach_angle);
                  setDraftApproved(false);
                  setCopied(false);
                }}
              >
                Reset
              </button>
            )}
            <button
              className={`rounded px-2.5 py-0.5 font-medium disabled:opacity-40 ${draftApproved ? "bg-teal-700 text-white" : "bg-teal-700 text-white hover:bg-teal-800"}`}
              disabled={draftSaving || !draftText.trim()}
              onClick={approveDraft}
            >
              {draftApproved ? "Approved ✓" : draftSaving ? "Saving…" : "Approve draft"}
            </button>
            <button
              className="rounded border border-teal-300 bg-white px-2 py-0.5 text-teal-900 hover:bg-teal-100"
              onClick={() => {
                navigator.clipboard.writeText(draftText);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        <textarea
          className="w-full rounded border border-teal-200 bg-white p-2 text-sm text-stone-900"
          rows={4}
          value={draftText}
          onChange={(e) => {
            setDraftText(e.target.value);
            onDraftChange(e.target.value);
            setDraftApproved(false);
            setCopied(false);
          }}
        />
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-teal-800">
          <span>Edit before approving or copying. Company-level only — do not include personal emails or phone numbers.</span>
          {draftErr && <span className="text-red-700">{draftErr}</span>}
        </div>
      </div>

      {/* Day-30 outcome check (lead-to-demo measurement) */}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-stone-200 pt-2.5 text-xs text-stone-600">
        <span className="font-medium text-stone-700">Day-30 outcome:</span>
        {(["demo_booked", "replied", "no_reply"] as const).map((o) => (
          <button
            key={o}
            className={`rounded px-2 py-0.5 disabled:opacity-40 ${outcome === o ? "bg-stone-900 font-medium text-white" : "border border-stone-300 bg-white text-stone-700 hover:bg-stone-100"}`}
            disabled={outcomeSaving}
            onClick={() => saveOutcome(o)}
          >
            {OUTCOME_LABELS[o]}
          </button>
        ))}
        {outcomeSavedMsg && <span className="text-teal-800">{outcomeSavedMsg}</span>}
        {outcomeErr && <span className="text-red-700">{outcomeErr}</span>}
      </div>
    </article>
  );
}
