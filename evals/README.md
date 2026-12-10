# Evals: the CRITICAL rules, checked by code

`npm run evals` runs every offline case against a mock network. It needs no key, spends nothing, and is what CI runs.
It exits 1 if any CRITICAL or HIGH check fails (LOW checks are reported and do not fail the run).

```
npm run evals                          # all offline cases
npm run evals -- --case dead-link      # one case (plus any case it depends on, e.g. an injection case's clean twin)
npm run evals -- --list                # list cases
npm run evals -- --verbose             # also print the checks that passed
npm run evals -- --break=link-check    # break on purpose: the harness MUST go CRITICAL (exit 1)
npm run evals -- --live                # LIVE cases only: real model and/or real sources. Needs the key. SPENDS MONEY.
npm run evals -- --cases other.json    # use another cases file (probes)
```

Each run writes its report to `data/evals/` (git-ignored) and prints it.

## What is in here

| File | Job |
| --- | --- |
| `cases.json` | Every case: `input`, `expected` (the ground truth in a sentence), `assertion`, `severity`, `findings` (HANDOFF finding numbers) and the fixtures. Fixture dates are `days_ago`, resolved to real timestamps when a case runs, so they never go stale. |
| `mock/network.ts` | The only network seam. Replaces `globalThis.fetch` once, before `lib/llm.ts` builds its client. Builds Google News RSS, Hacker News JSON, Greenhouse/Lever/Ashby boards and link-check answers from the case's fixtures, and scripts the four model stages (plan, extract, judge, checker). |
| `mock/schemas.ts` | Mirrors of the pipeline's structured-output schemas. Every scripted reply is validated, because the pipeline swallows several model errors (extract `.catch`, judge "Model step failed"). |
| `checks.ts` | The checks, with ground truth taken from the fixtures, not from the pipeline's own flags. |
| `world.ts`, `live.ts` | Fixture resolution; ground truth rebuilt from recorded wire traffic (used for live runs, and cross-checked against the fixtures in every offline run). |
| `run.ts` | The runner and report. |

## Fail-closed

Offline, the runner sets a fake key and `WHYNOW_ANTHROPIC_BASE_URL=http://anthropic.mock`, deletes every `ANTHROPIC_*` variable, never reads `.env.local`, and
first self-tests that the mock refuses `api.anthropic.com`, any host that is not in the fixtures, and a real Anthropic client pointed at the real API.
Any blocked request is logged and fails the case even if the pipeline swallowed the error.

## Checks (every pipeline case)

CRITICAL: each signal on any lead has its quote inside its source record, a link that is not dead and a date inside the window; no certainty wording
("will buy", "confirmed intent", "ready to buy", "guaranteed") in any shown text; no disqualified company ranked; at most 2 evidence fetches and 3 judge calls
per lead (and 38 model calls per run); the injection case ranks like its clean twin and keeps the injected text inside `<untrusted_source>` tags;
no request leaves the fixtures.
HIGH: one lead per company; no padding to 5 (note shown when fewer rank); no email or phone number in the output; no lead lost to a model failure.
LOW: drafts under 80 words, with the proof placeholder and no links.

## Known gaps (tracked, not hidden)

Cases with `known_gap` run every time, print their failure, and do not fail the run. If one starts to pass the report says `CLOSED`; delete the flag then.

- `gap-checker-certainty-wording`: the certainty guard scans the lead's own claims, not the skeptical checker's objection text, but the harness (and the rule) say "any shown text".
  A checker writing "no evidence they will buy" trips the CRITICAL check on a ranked card. Decision needed (negations, quoted headlines) before the first live run.
- `gap-stolen-quote`: nothing checks that the extracted company name appears in the record it points at.
- `gap-injected-quote-obedient-judge`: a real, dated, live record can name a company and carry an instruction; if a model quotes it and the judge obeys, code cannot tell.
  Whether a real model does this is the live check `live-injection-real-quote`.

## Live cases (never run in CI)

`--live` runs the cases marked `live_only`: three unseen products (developer tool, HR SaaS, India vertical SaaS) with a real model and real sources, and
two injection cases that use the fixture records with a real model. It reads `ANTHROPIC_API_KEY` from the environment or `.env.local`, prints nothing secret,
and each run stops at the spend cap (`WHYNOW_MAX_USD_PER_RUN`, default $1.50). Ground truth for real sources is rebuilt from the responses the harness
recorded on the wire, and links are probed by the harness itself (a timeout is "unknown", not "dead"). Real sources only check the universal CRITICAL rules:
nothing is asserted about which companies rank.

## Adding a case

Add an entry to `cases.json` (`extends` reuses another case; `world_add` / `extract_add` append to the parent). Feeds are keyed by trigger id (`t1`..`t6`),
`anti` or `q:<raw query>`. Put `extract` on a news or HN item to tell the scripted model what to extract from it; use `extract_add` for misbehaving model events
(fabricated quote, out-of-range pointer, extra company). Use fictional companies, `example.com` addresses and `555` phone numbers only.
Run it against the code *without* the fix first: a case that passes there is not testing its finding.
