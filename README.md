# Kairo · Why-Now Engine

**Job titles tell you who *could* buy. Signals tell you who needs it *now*, with receipts.**

Built for the Mesa GTM Buildathon (PS3 · SBL.so: *Identifying customers before they start looking for a solution*).

Give it a B2B SaaS product (URL or description) and an ICP. It returns companies ranked by likelihood to buy in the next 30 days (**a prediction, never a fact**). Every lead comes with dated public signals, source links, quotes verified against the source in code, an evidence trail behind the score, a suggested buyer role, and an outreach draft for human review. Nothing is ever sent.

## Run it locally

```bash
npm install
cp .env.example .env.local   # then add your ANTHROPIC_API_KEY
npm run dev                  # http://localhost:3000
```

## How it works

Input guard → understand the product → **trigger map (human approves)** → harvest Google News + Hacker News → extract events, **verify quote + date in code** → dedupe + disqualifiers → **careers-board hiring check** (Greenhouse/Lever/Ashby public APIs) → qualify the top 8 (evidence loop, max 2 extra fetches) → skeptic checker → deterministic score → **Ranked / Review / Rejected** + prediction ledger + cost meter.

- Full spec: [`CLAUDE.md`](CLAUDE.md)
- Plain-English brief + judge Q&A: [`docs/TECH_BRIEF.md`](docs/TECH_BRIEF.md)

## Deploy

Steps for Vercel (env vars, function durations, cost controls, pre-launch checklist): [`docs/DEPLOY.md`](docs/DEPLOY.md)

## Guardrails

Public/authorised data only (no LinkedIn, no logins, no review scraping) · the model never writes a URL or a date · a dead link or an unverifiable quote never reaches the screen · company-level data only, roles not people · $1.50 per-run kill switch · never pads the list to 5.
