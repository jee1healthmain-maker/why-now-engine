"use client";

import { useMemo, useState } from "react";
import { EXAMPLES } from "@/lib/examples";
import { scoreLead, RANK_THRESHOLD } from "@/lib/score";
import type { Lead, Plan, RunEvent, RunResult, SignalType } from "@/lib/types";
import { SIGNAL_TYPES } from "@/lib/types";

const TYPE_COLORS: Record<SignalType, string> = {
  hiring: "bg-blue-100 text-blue-800",
  funding: "bg-emerald-100 text-emerald-800",
  leadership: "bg-purple-100 text-purple-800",
  expansion: "bg-amber-100 text-amber-800",
  launch: "bg-pink-100 text-pink-800",
  partnership: "bg-cyan-100 text-cyan-800",
  regulatory: "bg-red-100 text-red-800",
  discussion: "bg-stone-200 text-stone-800",
  pain: "bg-orange-100 text-orange-800",
};

const PRIORITY = {
  act_today: { label: "Act today", cls: "bg-emerald-700 text-white" },
  this_week: { label: "This week", cls: "bg-emerald-100 text-emerald-800" },
  watch: { label: "Watch list", cls: "bg-stone-200 text-stone-700" },
} as const;

function Badge({ type }: { type: SignalType }) {
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${TYPE_COLORS[type]}`}>{type}</span>;
}

function fmtDate(iso: string) {
  return iso.slice(0, 10);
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

export default function Home() {
  const [product, setProduct] = useState("");
  const [icp, setIcp] = useState("");
  const [windowDays, setWindowDays] = useState(90);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<{ stage: string; msg: string; t: number }[]>([]);
  const [cost, setCost] = useState({ usd: 0, calls: 0 });
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enabledTypes, setEnabledTypes] = useState<Set<SignalType>>(new Set(SIGNAL_TYPES));
  const [showRejected, setShowRejected] = useState(false);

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
    setRunning(true);
    const t0 = Date.now();
    try {
      const res = await fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product, icp, window_days: windowDays, plan }) });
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

  function exportCsv() {
    if (!result) return;
    const rows = [["rank", "company", "score", "priority", "confidence", "why_now", "signal_type", "signal_date", "source_url", "quote", "buyer_role", "outreach_draft"]];
    reranked.forEach(({ lead, b, adj }, i) => {
      const s = b.usedSignals[0] ?? lead.signals.find(isVerified); // verified signals only; never a dropped one
      rows.push([String(i + 1), lead.company, String(adj), lead.priority ?? "", lead.confidence, lead.why_now, s?.type ?? "", s ? fmtDate(s.published_at) : "", s?.url ?? "", s?.quote ?? "", lead.buyer_role, lead.outreach_angle]);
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
      <header className="mb-6 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Kairo · Why-Now Engine</h1>
          <p className="text-stone-600">Job titles tell you who <em>could</em> buy. Signals tell you who needs it <em>now</em>, with receipts.</p>
        </div>
        <div className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-right text-sm">
          <div className="text-stone-500">Run cost</div>
          <div className="font-mono text-lg">${cost.usd.toFixed(3)}</div>
          <div className="text-xs text-stone-500">{cost.calls} model calls · cap ${process.env.NEXT_PUBLIC_MAX_USD ?? "1.50"}</div>
        </div>
      </header>

      {/* STEP 1: input */}
      <section className="mb-6 rounded-xl border border-stone-300 bg-white p-5">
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
          <button className="ml-auto rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-40" disabled={planning || running || !product || !icp} onClick={makePlan}>
            {planning ? "Reading the product…" : "Build trigger map"}
          </button>
        </div>
      </section>

      {error && <div className="mb-6 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</div>}

      {/* STEP 2: trigger map (human in the loop) */}
      {plan && (
        <section className="mb-6 rounded-xl border border-stone-300 bg-white p-5">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-semibold">2 · Trigger map <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-xs font-normal text-amber-800">human checkpoint: edit or switch off triggers, then approve</span></h2>
            <span className="text-xs text-stone-500">product read from: {plan.product_source} · region: {plan.region}</span>
          </div>
          <p className="mb-1 text-sm"><span className="text-stone-500">Product:</span> {plan.product_brief}</p>
          <p className="mb-1 text-sm"><span className="text-stone-500">Buyer:</span> {plan.buyer}</p>
          <p className="mb-3 text-sm"><span className="text-stone-500">Problems it solves:</span> {plan.problems.join(" · ")}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-stone-500">
                <tr><th className="p-1">Use</th><th className="p-1">What just happened</th><th className="p-1">Type</th><th className="p-1">News query</th><th className="p-1">Half-life</th><th className="p-1">Strength</th><th className="p-1">Why it implies need</th></tr>
              </thead>
              <tbody>
                {plan.triggers.map((t) => (
                  <tr key={t.id} className={`border-t border-stone-200 align-top ${t.enabled ? "" : "opacity-40"}`}>
                    <td className="p-1"><input type="checkbox" checked={t.enabled} onChange={(e) => updateTrigger(t.id, { enabled: e.target.checked })} /></td>
                    <td className="p-1 font-medium">{t.event}</td>
                    <td className="p-1"><Badge type={t.signal_type} /></td>
                    <td className="p-1"><input className="w-56 rounded border border-stone-300 px-2 py-1 font-mono text-xs" value={t.news_query} onChange={(e) => updateTrigger(t.id, { news_query: e.target.value })} /></td>
                    <td className="p-1 font-mono text-xs">{t.half_life_days}d</td>
                    <td className="p-1 font-mono text-xs">{t.strength.toFixed(2)}</td>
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
            <button className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-40" disabled={running || !plan.triggers.some((t) => t.enabled)} onClick={run}>
              {running ? "Hunting…" : "Approve and find accounts"}
            </button>
          </div>
        </section>
      )}

      {/* live progress */}
      {(running || log.length > 0) && (
        <section className="mb-6 rounded-xl border border-stone-300 bg-stone-900 p-4 font-mono text-xs text-stone-200">
          {log.map((l, i) => (
            <div key={i}><span className="text-stone-500">{l.t.toFixed(1)}s</span> <span className="text-emerald-400">[{l.stage}]</span> {l.msg}</div>
          ))}
          {running && <div className="animate-pulse text-stone-400">working…</div>}
        </section>
      )}

      {/* results */}
      {result && (
        <section className="mb-10">
          <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
            <span className="rounded bg-emerald-100 px-2 py-1 text-emerald-800">{reranked.length} ranked</span>
            <span className="rounded bg-amber-100 px-2 py-1 text-amber-800">{review.length} in human review</span>
            <span className="rounded bg-stone-200 px-2 py-1 text-stone-700">{rejected.length} rejected, with reasons</span>
            <span className="text-stone-500">{result.records_scanned} dated records scanned · {((Date.parse(result.finished_at) - Date.parse(result.started_at)) / 1000).toFixed(0)}s · ${result.cost_usd.toFixed(3)}</span>
            <button className="ml-auto rounded border border-stone-300 bg-white px-3 py-1 text-xs hover:bg-stone-100" onClick={exportCsv}>Export CSV</button>
          </div>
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
              <LeadCard key={lead.key} lead={lead} rank={i + 1} shownScore={adj} moved={fullOrder.indexOf(lead.key) - i} breakdown={b} />
            ))}
          </div>

          {review.length > 0 && (
            <div className="mt-6">
              <h3 className="mb-2 font-semibold">Human review queue <span className="text-sm font-normal text-stone-500">(ambiguous cases are routed, never force-classified)</span></h3>
              {review.map((l) => (
                <div key={l.key} className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                  <span className="font-medium">{l.company}</span> · {l.reasons.join(" · ")}
                  {sourceOf(l) && <a className="ml-2 text-xs text-blue-700 underline" href={sourceOf(l)!.url} target="_blank" rel="noreferrer">source ↗</a>}
                  {dropSummary(l) && <span className="ml-2 text-xs text-stone-500">{dropSummary(l)}</span>}
                </div>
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
                      <td className="p-1">{sourceOf(l) && <a className="text-blue-700 underline" href={sourceOf(l)!.url} target="_blank" rel="noreferrer">source</a>}{dropSummary(l) && <div className="text-stone-500">{dropSummary(l)}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <footer className="mt-8 border-t border-stone-300 pt-3 text-xs text-stone-500">
            Scores are predictions of buying likelihood in the next ~30 days, not confirmed intent. Every shown signal links to a public, dated source; the quote is checked against that source in code. Outreach is a draft for human review and is never sent. Known limitation: the checker model ({result.leads.find((l) => l.checker)?.checker?.model ?? "n/a"}) is from the same model family as the maker. Ranked leads are written to a prediction ledger for a 30-day check.
          </footer>
        </section>
      )}
    </main>
  );
}

function LeadCard({ lead, rank, shownScore, moved, breakdown }: { lead: Lead; rank: number; shownScore: number; moved: number; breakdown: ReturnType<typeof scoreLead> }) {
  const [copied, setCopied] = useState(false);
  const conf = { high: "bg-emerald-100 text-emerald-800", medium: "bg-amber-100 text-amber-800", low: "bg-stone-200 text-stone-700" }[lead.confidence];
  return (
    <article className="rounded-xl border border-stone-300 bg-white p-5">
      <div className="flex items-start gap-4">
        <div className="w-10 text-2xl font-semibold text-stone-400">#{rank}</div>
        <div className="flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-semibold">{lead.company}</h3>
            {lead.priority && <span className={`rounded px-2 py-0.5 text-xs font-semibold ${PRIORITY[lead.priority].cls}`}>{PRIORITY[lead.priority].label}</span>}
            <span className={`rounded px-2 py-0.5 text-xs ${conf}`}>{lead.confidence} confidence</span>
            {moved !== 0 && <span className={`text-xs ${moved > 0 ? "text-emerald-700" : "text-red-700"}`}>{moved > 0 ? `▲${moved}` : `▼${-moved}`} vs all signals</span>}
          </div>
          <p className="text-sm text-stone-600">{lead.what_they_do}</p>
          <p className="mt-2 text-sm"><span className="font-medium">Why now:</span> {lead.why_now}</p>
          <p className="text-sm"><span className="font-medium">Why fit:</span> {lead.why_fit}</p>
        </div>
        <div className="text-right">
          <div className={`font-mono text-3xl ${shownScore >= RANK_THRESHOLD ? "" : "text-stone-400"}`}>{shownScore}</div>
          <div className="text-[11px] text-stone-500">likely in 30d (prediction)</div>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {lead.signals.filter(isVerified).map((s, i) => (
          <div key={i} className={`rounded-lg border p-2 text-sm ${breakdown.usedSignals.includes(s) ? "border-stone-200" : "border-dashed border-stone-200 opacity-40"}`}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
              <Badge type={s.type} />
              <span className="font-mono">{fmtDate(s.published_at)}</span>
              <span>{s.age_days}d ago · half-life {s.half_life_days}d</span>
              <span>· {s.publisher}</span>
              <span className={s.quote_found ? "text-emerald-700" : "text-red-700"}>{s.quote_found ? "✓ quote found in source" : "✗ quote not found"}</span>
              <span className={s.link_status === "ok" ? "text-emerald-700" : s.link_status === "dead" ? "text-red-700" : "text-stone-500"}>link {s.link_status}</span>
              <a className="text-blue-700 underline" href={s.url} target="_blank" rel="noreferrer">source ↗</a>
            </div>
            <div className="mt-1">{s.event_summary}</div>
            <div className="mt-1 border-l-2 border-stone-300 pl-2 text-stone-600 italic">“{s.quote}”</div>
          </div>
        ))}
      </div>

      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div>
          <h4 className="mb-1 text-xs font-semibold uppercase text-emerald-800">Evidence (cited)</h4>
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

      <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm">
        <div className="mb-1 flex items-center justify-between text-xs text-blue-800">
          <span className="font-semibold">Outreach angle{lead.buyer_role ? ` · approach: ${lead.buyer_role} (role, not a person)` : ""} · draft for human review, never auto-sent</span>
          <button className="rounded border border-blue-300 bg-white px-2 py-0.5" onClick={() => { navigator.clipboard.writeText(lead.outreach_angle); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <div className="whitespace-pre-line">{lead.outreach_angle}</div>
      </div>
    </article>
  );
}
