/* One-command runner and per-stage report for Why-Now Engine.
 *
 * Usage:
 *   npm run report -- --examples
 *   npm run report -- --product "https://..." --icp "B2B SaaS..." --window 90
 *   npm run report -- --offline                 # smoke test via PR 1 mock network (no key, no spend)
 *   npm run report -- --examples --offline      # run all 3 built-in examples through the offline mock
 */
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { EXAMPLES } from "../lib/examples";
import type { RunEvent, RunResult } from "../lib/types";
import type { CasesFile } from "../evals/types";
import { forceOfflineEnv, installNetwork, newLog, type CaseContext } from "../evals/mock/network";
import { resolveWorld } from "../evals/world";

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const hasFlag = (name: string) => args.includes(name);
const getOpt = (name: string): string | undefined => {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const OFFLINE = hasFlag("--offline");
const USE_EXAMPLES = hasFlag("--examples");
const HELP = hasFlag("--help") || hasFlag("-h");
const PRODUCT = getOpt("--product");
const ICP = getOpt("--icp");
const WINDOW_RAW = getOpt("--window");

interface RunTarget {
  label: string;
  product: string;
  icp: string;
  windowDays: number;
}

interface StageStamp {
  at_ms: number;
  stage: string;
  msg: string;
}

interface ReportEntry {
  label: string;
  product: string;
  icp: string;
  window_days: number;
  mode: "offline" | "live";
  plan_ms: number;
  plan_cost_usd: number;
  plan_calls: number;
  run_ms: number;
  total_ms: number;
  total_cost_usd: number;
  total_calls: number;
  result: RunResult;
  stage_events: StageStamp[];
}

function usage() {
  console.log(
    [
      "Why-Now Engine run report",
      "",
      "Usage:",
      '  npm run report -- --examples [--window 90]',
      '  npm run report -- --product "<url or description>" --icp "<icp>" [--window 90]',
      "  npm run report -- --offline [--examples] [--window 90]",
      "",
      "Outputs:",
      "  data/runs/<run_id>.json          Full run result, plan metrics, and timestamped stage events",
      "  data/runs/report-<timestamp>.md  Markdown summary table + per-stage breakdown",
    ].join("\n"),
  );
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)}s`;
}

function fmtPct(rate: number | null | undefined): string {
  if (rate == null) return "n/a";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtStageTimes(result: RunResult, planMs: number): string {
  const sm = result.metrics?.stage_ms;
  if (!sm) return `plan ${fmtSec(planMs)}`;
  return [
    `plan ${fmtSec(planMs)}`,
    `harvest ${fmtSec(sm.harvest)}`,
    `extract ${fmtSec(sm.extract)}`,
    `verify ${fmtSec(sm.verify)}`,
    `careers ${fmtSec(sm.careers)}`,
    `judge ${fmtSec(sm.judge)}`,
    `link_check ${fmtSec(sm.link_check)}`,
    `score ${fmtSec(sm.score)}`,
  ].join(" | ");
}

function formatMarkdown(entries: ReportEntry[], startedIso: string): string {
  const lines: string[] = [];
  const modeLabel = entries[0]?.mode === "offline" ? "OFFLINE SMOKE (PR 1 mock network, fake key, $0 real spend)" : "LIVE";
  lines.push(`# Why-Now Engine Run Report`);
  lines.push("");
  lines.push(`- **Generated:** ${startedIso}`);
  lines.push(`- **Mode:** ${modeLabel}`);
  lines.push(`- **Runs:** ${entries.length}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Run | Records | Quote match | Ranked / Review / Rejected | Time (plan + run) | Cost (plan + run) | Status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");

  for (const e of entries) {
    const m = e.result.metrics;
    const ranked = m?.ranked ?? e.result.leads.filter((l) => l.status === "ranked").length;
    const review = m?.review ?? e.result.leads.filter((l) => l.status === "review").length;
    const rejected = m?.rejected ?? e.result.leads.filter((l) => l.status === "rejected").length;
    const timeStr = `${fmtSec(e.total_ms)} (${fmtSec(e.plan_ms)} + ${fmtSec(e.run_ms)})`;
    const costStr = `$${e.total_cost_usd.toFixed(4)} ($${e.plan_cost_usd.toFixed(4)} + $${e.result.cost_usd.toFixed(4)})`;
    lines.push(
      `| ${e.label} | ${e.result.records_scanned} | ${fmtPct(m?.quote_match_rate)} | ${ranked} / ${review} / ${rejected} | ${timeStr} | ${costStr} | ${e.result.status} |`,
    );
  }

  for (const e of entries) {
    const m = e.result.metrics;
    const rankedLeads = e.result.leads.filter((l) => l.status === "ranked");
    lines.push("");
    lines.push(`## ${e.label}`);
    lines.push("");
    lines.push(`- **Run ID:** \`${e.result.run_id}\``);
    lines.push(`- **Window:** last ${e.window_days} days`);
    lines.push(`- **Status:** ${e.result.status}`);
    lines.push(`- **Time:** ${fmtSec(e.total_ms)} (plan ${fmtSec(e.plan_ms)} + run ${fmtSec(e.run_ms)})`);
    lines.push(`- **Cost:** $${e.total_cost_usd.toFixed(4)} (plan $${e.plan_cost_usd.toFixed(4)} [${e.plan_calls} call] + run $${e.result.cost_usd.toFixed(4)} [${e.result.llm_calls} calls])`);
    lines.push(`- **Stage times:** ${fmtStageTimes(e.result, e.plan_ms)}`);
    if (m) {
      const bySource = Object.entries(m.records_by_source)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      lines.push(`- **Records:** ${e.result.records_scanned} (${bySource || "none"})`);
      lines.push(
        `- **Extraction & verify:** ${m.events_extracted} events, quote match ${fmtPct(m.quote_match_rate)}, ${m.invalid_pointers} invalid pointers, ${m.quote_mismatches} quote mismatches, ${m.out_of_window} out of window`,
      );
      lines.push(
        `- **Funnel:** ${m.companies} companies -> ${m.judged} judged (${m.careers_confirmed} careers confirmed, ${m.evidence_fetches} evidence fetches) -> ${m.ranked} ranked / ${m.review} review / ${m.rejected} rejected`,
      );
      lines.push(`- **Links checked:** ok=${m.links.ok}, dead=${m.links.dead}, timeout=${m.links.timeout}`);
    }
    if (e.result.notes.length) {
      lines.push(`- **Notes:** ${e.result.notes.join(" | ")}`);
    }
    if (rankedLeads.length) {
      lines.push("");
      lines.push("### Ranked leads");
      lines.push("");
      lines.push("| # | Company | Score | Priority | Confidence | Verified signals |");
      lines.push("| --- | --- | --- | --- | --- | --- |");
      rankedLeads.forEach((l, i) => {
        lines.push(`| ${i + 1} | ${l.company} | ${l.score} | ${l.priority ?? "-"} | ${l.confidence} | ${l.signals.length} |`);
      });
    }
  }
  lines.push("");
  return lines.join("\n");
}

function printConsoleReport(entries: ReportEntry[], reportPath: string, jsonPaths: string[]) {
  console.log("");
  console.log("=".repeat(76));
  console.log(`WHY-NOW ENGINE RUN REPORT (${entries[0]?.mode === "offline" ? "OFFLINE SMOKE" : "LIVE"})`);
  console.log("=".repeat(76));
  for (const e of entries) {
    const m = e.result.metrics;
    const ranked = m?.ranked ?? e.result.leads.filter((l) => l.status === "ranked").length;
    const review = m?.review ?? e.result.leads.filter((l) => l.status === "review").length;
    const rejected = m?.rejected ?? e.result.leads.filter((l) => l.status === "rejected").length;
    console.log("");
    console.log(`[${e.label}]  status=${e.result.status}  run_id=${e.result.run_id}`);
    console.log(`  records:      ${e.result.records_scanned} (${m ? Object.entries(m.records_by_source).map(([k, v]) => `${k}:${v}`).join(", ") || "none" : "n/a"})`);
    console.log(`  quote-match:  ${fmtPct(m?.quote_match_rate)}  (events=${m?.events_extracted ?? 0}, invalid_ptr=${m?.invalid_pointers ?? 0}, mismatch=${m?.quote_mismatches ?? 0}, stale=${m?.out_of_window ?? 0})`);
    console.log(`  outcomes:     ${ranked} ranked / ${review} review / ${rejected} rejected  (companies=${m?.companies ?? e.result.leads.length}, judged=${m?.judged ?? 0}, careers=${m?.careers_confirmed ?? 0})`);
    console.log(`  links:        ok=${m?.links.ok ?? 0}, dead=${m?.links.dead ?? 0}, timeout=${m?.links.timeout ?? 0}`);
    console.log(`  time:         ${fmtSec(e.total_ms)}  (plan ${fmtSec(e.plan_ms)} + run ${fmtSec(e.run_ms)})`);
    console.log(`  cost:         $${e.total_cost_usd.toFixed(4)}  (plan $${e.plan_cost_usd.toFixed(4)} + run $${e.result.cost_usd.toFixed(4)}; calls=${e.total_calls})`);
    console.log(`  stage times:  ${fmtStageTimes(e.result, e.plan_ms)}`);
    if (e.result.notes.length) console.log(`  notes:        ${e.result.notes.join(" | ")}`);
  }
  console.log("");
  console.log(`Markdown report: ${path.relative(ROOT, reportPath)}`);
  for (const p of jsonPaths) console.log(`Run JSON:        ${path.relative(ROOT, p)}`);
}

async function main() {
  if (HELP || (!OFFLINE && !USE_EXAMPLES && !PRODUCT)) {
    usage();
    process.exit(HELP ? 0 : 2);
  }
  if (PRODUCT && !ICP) {
    console.error("--product requires --icp.");
    process.exit(2);
  }

  const parsedWindow = WINDOW_RAW ? Number(WINDOW_RAW) : 90;
  if (!Number.isFinite(parsedWindow) || parsedWindow < 7 || parsedWindow > 180) {
    console.error("--window must be a number between 7 and 180.");
    process.exit(2);
  }
  const windowDays = Math.round(parsedWindow);

  let offlineCaseCtx: (() => CaseContext) | null = null;
  let offlineDefaultTarget: RunTarget | null = null;

  if (OFFLINE) {
    forceOfflineEnv();
    const net = installNetwork();
    const casesFile = JSON.parse(readFileSync(path.join(ROOT, "evals", "cases.json"), "utf8")) as CasesFile;
    const baseCase = casesFile.cases.find((c) => c.id === "clean-baseline");
    if (!baseCase) throw new Error("evals/cases.json is missing the clean-baseline case for --offline smoke runs");
    const planFixture = baseCase.plan ?? casesFile.defaults.plan;
    const worldFixture = baseCase.world ?? {};
    offlineDefaultTarget = {
      label: `Offline smoke (${baseCase.id})`,
      product: baseCase.input?.product ?? casesFile.defaults.product,
      icp: baseCase.input?.icp ?? casesFile.defaults.icp,
      windowDays: WINDOW_RAW ? windowDays : (baseCase.input?.window_days ?? casesFile.defaults.window_days),
    };
    offlineCaseCtx = () => {
      const ctx: CaseContext = {
        world: resolveWorld(worldFixture, planFixture, Date.now()),
        script: {
          plan: planFixture,
          judgeDefault: casesFile.defaults.judge,
          judge: baseCase.judge ?? {},
          checkerDefault: casesFile.defaults.checker,
          checker: baseCase.checker ?? {},
          extra: baseCase.extract_extra ?? [],
        },
        log: newLog(),
        breakLinkCheck: false,
        realSources: false,
        realModel: false,
      };
      net.setCase(ctx);
      return ctx;
    };
  } else {
    // Live mode: load .env.local only if no LLM API key is already set (never log or print the key).
    if (!process.env.ANTHROPIC_API_KEY && !process.env.GEMINI_API_KEY) {
      try {
        process.loadEnvFile(path.join(ROOT, ".env.local"));
      } catch {
        /* checked below */
      }
    }
    if (!process.env.ANTHROPIC_API_KEY && !process.env.GEMINI_API_KEY) {
      console.error("No LLM API key found (set ANTHROPIC_API_KEY or GEMINI_API_KEY in environment or .env.local). Use --offline for a zero-spend smoke run.");
      process.exit(2);
    }
  }

  // Dynamic imports AFTER forceOfflineEnv() + installNetwork() so lib/llm builds its client with the mock fetch in offline mode.
  const { buildPlan, CAPS, guardInput, runPipeline } = await import("../lib/pipeline");
  const { Meter } = await import("../lib/llm");

  const targets: RunTarget[] = [];
  if (USE_EXAMPLES) {
    for (const ex of EXAMPLES) targets.push({ label: ex.label, product: ex.product, icp: ex.icp, windowDays });
  }
  if (PRODUCT && ICP) {
    targets.push({ label: `Custom: ${PRODUCT.slice(0, 48)}`, product: PRODUCT, icp: ICP, windowDays });
  }
  if (!targets.length && OFFLINE && offlineDefaultTarget) {
    targets.push(offlineDefaultTarget);
  }

  const runsDir = path.join(ROOT, "data", "runs");
  mkdirSync(runsDir, { recursive: true });

  const startedAt = new Date();
  const entries: ReportEntry[] = [];
  const jsonPaths: string[] = [];

  for (const target of targets) {
    const bad = guardInput(target.product, target.icp);
    if (bad) {
      console.error(`[${target.label}] Input guard rejected input: ${bad}`);
      process.exit(2);
    }

    const ctx = offlineCaseCtx ? offlineCaseCtx() : null;
    console.log(`\nRunning: ${target.label} (window=${target.windowDays}d, mode=${OFFLINE ? "offline" : "live"})...`);

    // 1. Trigger map (timed, its own Meter)
    const planMeter = new Meter(CAPS.costUsd);
    const planStart = Date.now();
    const plan = await buildPlan(target.product, target.icp, planMeter);
    const planMs = Date.now() - planStart;
    console.log(`  [plan] ${plan.triggers.length} triggers built in ${fmtSec(planMs)} ($${planMeter.usd.toFixed(4)})`);

    // 2. Approve plan unchanged and run pipeline with timestamped stage events
    const stageEvents: StageStamp[] = [];
    const runStart = Date.now();
    const emit = (ev: RunEvent) => {
      if (ev.type === "stage") {
        const atMs = Date.now() - runStart;
        stageEvents.push({ at_ms: atMs, stage: ev.stage, msg: ev.msg });
        console.log(`  [${fmtSec(atMs)} ${ev.stage}] ${ev.msg}`);
      }
    };
    const result = await runPipeline({ product: target.product, icp: target.icp, window_days: target.windowDays, plan }, emit);
    const runMs = Date.now() - runStart;

    if (ctx && ctx.log.blocked.length > 0) {
      throw new Error(`Offline mock blocked unexpected network request(s): ${ctx.log.blocked.join("; ")}`);
    }

    const entry: ReportEntry = {
      label: target.label,
      product: target.product,
      icp: target.icp,
      window_days: target.windowDays,
      mode: OFFLINE ? "offline" : "live",
      plan_ms: planMs,
      plan_cost_usd: Number(planMeter.usd.toFixed(6)),
      plan_calls: planMeter.calls,
      run_ms: runMs,
      total_ms: planMs + runMs,
      total_cost_usd: Number((planMeter.usd + result.cost_usd).toFixed(6)),
      total_calls: planMeter.calls + result.llm_calls,
      result,
      stage_events: stageEvents,
    };
    entries.push(entry);

    const jsonPath = path.join(runsDir, `${result.run_id}.json`);
    writeFileSync(jsonPath, JSON.stringify(entry, null, 2) + "\n", "utf8");
    jsonPaths.push(jsonPath);
  }

  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(runsDir, `report-${stamp}.md`);
  writeFileSync(reportPath, formatMarkdown(entries, startedAt.toISOString()), "utf8");

  printConsoleReport(entries, reportPath, jsonPaths);
}

main().catch((e) => {
  console.error((e as Error).message || String(e));
  process.exit(1);
});
