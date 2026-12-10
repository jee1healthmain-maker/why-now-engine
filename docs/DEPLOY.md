# Deploying the Why-Now Engine to Vercel

Docs only: nothing here is built or deployed yet. Vercel facts below were checked on 10 Dec 2026 against the page named next to each. Vercel changes limits and names; re-check before launch. Where a number could not be confirmed, this says so.

## 1. Prerequisites

- A Vercel account and the team that will host the demo (open decision, see section 10).
- Read access to the GitHub repo (https://github.com/jee1healthmain-maker/why-now-engine); Vercel's GitHub app must be allowed on it.
- An Anthropic API key, shared privately with whoever deploys. It never goes in chat, Drive, Git or PR text.
- A local pass of `npx next typegen`, `npx tsc --noEmit`, `npx eslint app lib`, `npm run build` (see the README).
- Next.js 16 is used. AGENTS.md says to read `node_modules/next/dist/docs/` before relying on any Next API.

## 2. Import the repo into Vercel

1. Vercel dashboard, Add New, Project, Import the GitHub repo. Framework preset: Next.js (auto-detected). Leave build and output settings at their defaults.
2. Before the first deploy, add the environment variables in section 3 (the first build can run without them, but runs will fail with "ANTHROPIC_API_KEY is missing").
3. Production Branch is `main` (Vercel default). Every other branch and every PR gets a Preview deployment.
4. Deploy. Open the URL and run one built-in example (section 7).

## 3. Environment variables

Source: https://vercel.com/docs/environment-variables and https://vercel.com/docs/environment-variables/sensitive-environment-variables (checked 10 Dec 2026).

| Name | Required | Value | Notes |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | Yes | the key | Store as type **Secret** (Vercel's current name for "sensitive": write-only after saving; legacy "Sensitive" variables are treated as Secret). Scope: Production and Preview. Secrets are now also allowed in Development, but Development is not needed here: local work uses `.env.local`. |
| `WHYNOW_MAX_USD_PER_RUN` | No | default `1.5` | Per-run spend kill switch (section 6). Config type is fine. |
| `WHYNOW_MODEL_JUDGE` | No | default `claude-opus-5-5` | Model for the trigger map and the qualify step. |
| `WHYNOW_MODEL_FAST` | No | default `claude-haiku-5-5` | Model for extraction and the checker. |
| `NEXT_PUBLIC_MAX_USD` | No | default shown `1.50` | Display only; see below. |

Rules:

- **Never prefix a secret with `NEXT_PUBLIC_`.** Next.js inlines `NEXT_PUBLIC_` variables into the browser bundle at build time, so anyone can read them (Vercel's environment variables page, troubleshooting table, says the same). Only `NEXT_PUBLIC_MAX_USD` carries that prefix, and it is a harmless number.
- **`NEXT_PUBLIC_MAX_USD` drifts (finding 12).** `app/page.tsx` shows the cap from `NEXT_PUBLIC_MAX_USD` (default 1.50) while the server enforces `WHYNOW_MAX_USD_PER_RUN` (default 1.5). If only one is set, the screen and the real cap disagree. PR 3/6 removes the problem: `/api/plan` returns `cap_usd` from the server and the UI shows that. Until PR 3/6 merges, set both to the same value or set neither.
- **Scoping.** Each variable is applied per environment: Production (next production deployment), Preview (any non-production branch), Development (local `vercel dev` / `vercel env pull`), plus optional custom environments. Use the same key in Production and Preview, or give Preview its own key with a lower spend limit set in the Anthropic console (recommended, so a stray preview run cannot burn the production budget). The team policy "Separate Production Secret Values" (owners can enable it) would force different values per environment.
- **Changes apply only to new deployments.** After editing a variable, redeploy; the running deployment keeps the old value.
- Never print or commit `.env.local`. `.env.example` lists the names only.

## 4. Function durations

Sources, checked 10 Dec 2026:
https://vercel.com/docs/functions/configuring-functions/duration (page dated 2026-08-24),
https://vercel.com/docs/functions/limitations,
https://vercel.com/docs/fluid-compute.

The routes set `export const maxDuration = 300` in `app/api/run/route.ts` and `= 120` in `app/api/plan/route.ts`. This is the documented Next.js App Router way to set it. Vercel terminates a function that runs longer and returns a 504 `FUNCTION_INVOCATION_TIMEOUT`; the limit includes time spent sending a streamed response.

With Fluid compute (on by default for new projects since 23 Apr 2025, per the Fluid compute page):

| Plan | Default | Maximum | Extended maximum |
| --- | --- | --- | --- |
| Hobby | 300 s | 300 s | none |
| Pro | 300 s | 800 s | 1800 s (beta) |
| Enterprise | 300 s | 800 s | 1800 s (beta) |

Without Fluid compute: the current Vercel docs only publish the Fluid table above; the Duration, Limits and Fluid compute pages do not state limits for projects with Fluid compute turned off. **Not confirmed. Do not rely on 300 s on a project with Fluid compute disabled.** Check Settings, Functions, Fluid Compute in the project and leave it on (the default for new projects). If the deploy is an older project, check what `vercel inspect <deployment-url> --json` reports as each function's `timeout`; the Duration page documents that command.

Conclusion for this app:

- `maxDuration = 300` on `/api/run` is **at the Hobby maximum and the default on every plan**, so it is valid on any plan with Fluid compute on. `/api/plan` at 120 is valid everywhere.
- Whether a full run fits in 300 s is **unmeasured**: there has been no live run yet. A run can make up to 39 model calls (Opus: 1 + up to 24; Haiku: up to 6 extract + 8 checker) plus news, Hacker News, careers-board and link-check fetches. PR 2/6 reports per-stage times; use it on the 3 examples and one unseen product before launch.
- Known gap (finding 6): `lib/llm.ts` sets a 120 s timeout per attempt with 3 SDK retries, so one stuck model call can outlast the 300 s limit. Vercel would then cut the stream, with no final event. PR 5/6 is to add a model-call deadline. Until then, treat a 504 as possible.
- If runs are close to 300 s, options: raise `maxDuration` on `/api/run` (Pro allows up to 800 s; this needs a Pro team), or cut work (fewer judged candidates). Do not change it blind; measure first.
- Streaming: `/api/run` returns NDJSON events as stages finish, which keeps the client connection active. The Duration page notes that HTTP/1.1 clients and intermediaries may close idle connections and suggests streaming progress while work runs, which the stage events already do.

## 5. The ledger on /tmp is per instance and lost

`lib/ledger.ts` writes `ledger.jsonl` to `/tmp` when `process.env.VERCEL` is set (otherwise `data/`). On Vercel this is a scratch directory of one function instance: it is not shared across instances and is lost when the instance is recycled. A write failure is swallowed (the ledger is non-blocking). So on Vercel **the 30-day prediction ledger does not really persist.** For a demo that is acceptable; for the real day-30 outcome check it is not. PR 3/6 plans to put `feedback.jsonl` in `/tmp` as well, with the same limit.

Options for later (nothing is built here; each needs Durgesh's decision):

| Option | Pros | Cons |
| --- | --- | --- |
| Download the result / CSV from the UI after each run and keep it | No new infra, no new data store | Manual; easy to forget |
| A managed database (for example Postgres or a key-value store from the Vercel Marketplace) | Durable, shared across instances, queryable for the day-30 check | New dependency, secrets and cost; needs a retention and privacy decision (company-level data only) |
| Object storage append-per-run (one JSON file per run) | Simple, cheap | No append, need a listing step |
| Log drain: write the ledger row to the function logs and keep logs elsewhere | Almost no code | Log retention depends on plan; not queryable |
| Run locally for real outcome tracking, use Vercel for demos only | Local `data/` persists | Not a shared service |

Whatever is chosen, rows stay company-level: no personal emails or phones.

## 6. Cost controls (kill switch)

- `Meter` in `lib/llm.ts` adds the cost of each call from token usage and throws `BudgetExceeded` once `usd >= capUsd`, checked before every call. The cap is `CAPS.costUsd` = `WHYNOW_MAX_USD_PER_RUN` or 1.5.
- Run cost is therefore bounded by the cap plus whatever the last call costs. The trigger-map call in `/api/plan` uses its own meter and is not counted in the run's meter (finding 11); budget a few cents on top.
- Set a spend limit in the Anthropic console for the demo key as the second, independent brake. Use a separate key for Preview.
- Price table in `lib/llm.ts` is used only for the live meter; if model ids or prices change, update it, or the meter under-counts.
- Anyone with the URL can start runs and spend money. See section 8.

## 7. Confirm a full run finishes inside maxDuration

After the key is set, on a Preview deployment:

1. Run a built-in example from the UI. Watch the stage lines; the stream must reach its **final `result` event** and the results screen (ranked / review / rejected, cost, ledger footnote) must appear. An `error` event, or a stream that ends with no `result`, means failure (a 504 shows in the logs).
2. Vercel dashboard, project, Logs (Runtime Logs): filter to `/api/run`. Check the status is 200, not 504 `FUNCTION_INVOCATION_TIMEOUT`, and read the duration. Keep at least about 25 percent headroom under 300 s.
3. `vercel inspect <deployment-url> --json` and read each function's `timeout`; it should show 300 for `/api/run` and 120 for `/api/plan`.
4. Repeat for the 3 examples and one unseen product; note the slowest total. Record the numbers in the team's progress doc (Run results).
5. Run once with `WHYNOW_MAX_USD_PER_RUN=0.05` on Preview to see the kill switch end a run cleanly.

## 8. Optional: access code (decision for Durgesh)

Problem: a public URL lets anyone spend the API budget and run the pipeline. Not built; the options:

| Option | How | Pros | Cons |
| --- | --- | --- | --- |
| A. Vercel Authentication (default Standard Protection) | Project Settings, Deployment Protection | No code; free on all plans; only Vercel users with access can open it | Standard Protection covers previews and generated URLs, **not production domains**; to also cover production choose "All Deployments" (available on all plans). Judges and testers need a Vercel login. |
| B. Vercel Password Protection | Same settings page | One shared password, no accounts, covers whatever scope you choose | Pro plan only, **$20 per month per protected project**; not available on Hobby. |
| C. Shared access code in our API routes | A code in a Secret env var (for example `WHYNOW_ACCESS_CODE`), a field in the UI, checked in `/api/plan` and `/api/run` before any model call | Works on Hobby, no per-person login, can be rotated by changing the env var, we control wording | Code to write and test; shared secret leaks easily; must be a server-side check, never `NEXT_PUBLIC_`; needs rate limiting to stop guessing |
| D. Nothing, rely on the $ caps and the Anthropic spend limit | none | Zero effort, best for a quick demo | Anyone can burn the budget up to the limit; the page is public |
| E. Trusted IPs / Passport | Enterprise only | Strong | Not available unless on Enterprise |

Source for A, B, E: https://vercel.com/docs/deployment-protection (page dated 2026-09-15, checked 10 Dec 2026). Pricing may change; confirm in the dashboard.

Recommended default (to be confirmed by Durgesh): for a team-only preview, option A (All Deployments). For a public judging demo on Hobby, option C plus the Anthropic spend limit; on Pro, option B is the least work. A and B do not need any code change.

Note: with Deployment Protection on, the first request needs the Vercel cookie or password, so any external automation must use Vercel's Protection Bypass for Automation.

## 9. Pre-launch checklist

- [ ] Durgesh has decided: hosting team and plan, access-code option, whether the PR 3/6 cap fix is in.
- [ ] `ANTHROPIC_API_KEY` set as Secret in Production and Preview; a spend limit set in the Anthropic console.
- [ ] No secret has a `NEXT_PUBLIC_` prefix; `.env.local` is not committed.
- [ ] Fluid compute is on for the project (Settings, Functions).
- [ ] `WHYNOW_MAX_USD_PER_RUN` and `NEXT_PUBLIC_MAX_USD` agree, or PR 3/6 is merged.
- [ ] Preview build is green: `npx next typegen`, `npx tsc --noEmit`, `npx eslint app lib`, `npm run build` (and `npm run evals` once PR 1/6 is in).
- [ ] 3 examples and 1 unseen product each reach the final `result` event; slowest run well under 300 s; function logs show 200s.
- [ ] Kill-switch test passed (section 7, step 5).
- [ ] Access control chosen and verified from a logged-out browser.
- [ ] Results screen still shows the footnote "prediction, not confirmed intent", the checker same-family limitation, and the Rejected list.
- [ ] Team knows the ledger on Vercel is not durable (section 5) and has a way to keep results.
- [ ] Rules re-checked: no LinkedIn, no Reddit scraping, no personal data, nothing sent.

## 10. Decisions needed from Durgesh

1. Which Vercel team and plan hosts the demo (Hobby limit 300 s versus Pro 800 s).
2. Access control: A, B, C or D in section 8.
3. Where the ledger should live if it must survive (section 5).
4. Whether Preview gets a separate, lower-limit Anthropic key.
