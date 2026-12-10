import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

// Rent, per step (L10): the strongest model for judgment, a cheap model for mechanical extraction.
export const MODEL_JUDGE = process.env.WHYNOW_MODEL_JUDGE || "claude-opus-5-5";
export const MODEL_FAST = process.env.WHYNOW_MODEL_FAST || "claude-haiku-5-5";

// Optional Gemini fallback models used when ANTHROPIC_API_KEY is absent and GEMINI_API_KEY is set.
export const GEMINI_MODEL_JUDGE = process.env.WHYNOW_GEMINI_MODEL_JUDGE || "gemini-3-flash-preview";
export const GEMINI_MODEL_FAST = process.env.WHYNOW_GEMINI_MODEL_FAST || "gemini-3.5-flash-lite";

const GEMINI_FALLBACK_JUDGE = ["gemini-3-flash-preview", "gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"];
const GEMINI_FALLBACK_FAST = ["gemini-3.5-flash-lite", "gemini-3-flash-preview", "gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3.6-flash"];

// Models that returned a daily free-tier cap (skip them for the rest of this process).
const exhaustedGeminiModels = new Set<string>();

// $ per 1M tokens (input, output). Used for the live cost meter only.
const PRICES: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "gemini-2.5-pro": [1.25, 10],
  "gemini-3-flash-preview": [0.3, 2.5],
  "gemini-3.8-flash": [0.3, 2.5],
  "gemini-3.6-flash": [0.3, 2.5],
  "gemini-3.5-flash": [0.3, 2.5],
  "gemini-2.5-flash": [0.3, 2.5],
  "gemini-3.5-flash-lite": [0.1, 0.4],
  "gemini-3.1-flash-lite": [0.1, 0.4],
  "gemini-2.5-flash-lite": [0.1, 0.4],
};

function shouldUseGemini(): boolean {
  // Always honour an explicit Anthropic base URL (e.g. offline evals mock).
  if (process.env.WHYNOW_ANTHROPIC_BASE_URL) return false;
  if (process.env.WHYNOW_PROVIDER?.toLowerCase() === "gemini" && process.env.GEMINI_API_KEY) return true;
  if (process.env.ANTHROPIC_API_KEY) return false;
  return Boolean(process.env.GEMINI_API_KEY);
}

/** Returns the concrete model ID that will run for a requested slot (Anthropic default, or Gemini fallback). */
export function activeModel(requested: string): string {
  if (!shouldUseGemini()) return requested;
  if (requested.startsWith("gemini-")) return requested;
  return requested === MODEL_FAST ? GEMINI_MODEL_FAST : GEMINI_MODEL_JUDGE;
}

let _client: Anthropic | null = null;
function client() {
  if (!_client) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error("No LLM API key is set. Add ANTHROPIC_API_KEY (default) or GEMINI_API_KEY to .env.local (local) or Vercel env vars (prod).");
    }
    _client = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
      // Explicit base URL so a stray ANTHROPIC_BASE_URL in the shell can't redirect calls.
      baseURL: process.env.WHYNOW_ANTHROPIC_BASE_URL || "https://api.anthropic.com",
      // Finding 6: bound one stuck call well under Vercel's 300s maxDuration (55s × 3 attempts max).
      maxRetries: 2, // retry table: transient 429/5xx back off inside the SDK
      timeout: 55_000,
    });
  }
  return _client;
}

export class BudgetExceeded extends Error {}

// Kill switch (L8): a hard spend cap per run, checked before every call.
export class Meter {
  usd = 0;
  calls = 0;
  constructor(public capUsd: number, private onChange?: (usd: number, calls: number) => void) {}
  check() {
    if (this.usd >= this.capUsd) throw new BudgetExceeded(`Spend cap of $${this.capUsd.toFixed(2)} reached`);
  }
  add(model: string, usage: { input_tokens: number; output_tokens: number }) {
    const base = Object.keys(PRICES).find((k) => model.startsWith(k)) ?? MODEL_JUDGE;
    const [pi, po] = PRICES[base] ?? [4, 20];
    this.usd += (usage.input_tokens * pi + usage.output_tokens * po) / 1_000_000;
    this.calls += 1;
    this.onChange?.(this.usd, this.calls);
  }
}

export class ModelRefused extends Error {}

function toGeminiSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function stripCodeFence(text: string): string {
  const t = text.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  return m ? m[1].trim() : t;
}

async function structuredGemini<S extends z.ZodType>(opts: {
  model: string;
  system: string;
  user: string;
  schema: S;
  meter: Meter;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}): Promise<z.infer<S>> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing.");
  }
  const key: string = apiKey;
  const primaryModel = activeModel(opts.model);
  const fallbacks = opts.model === MODEL_FAST ? GEMINI_FALLBACK_FAST : GEMINI_FALLBACK_JUDGE;
  const modelChain = [primaryModel, ...fallbacks.filter((m) => m !== primaryModel)];
  const responseJsonSchema = toGeminiSchema(opts.schema);
  const thinkingLevel = opts.effort === "low" ? "MINIMAL" : "LOW";

  async function callOnce(extraNote?: string): Promise<z.infer<S>> {
    opts.meter.check();
    const userText = extraNote ? `${opts.user}\n\n${extraNote}` : opts.user;
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: opts.system }] },
      contents: [{ role: "user", parts: [{ text: userText }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema,
        thinkingConfig: { thinkingLevel },
        maxOutputTokens: Math.min(opts.maxTokens ?? 8192, 8192),
        temperature: 0.2,
      },
    });

    let lastErr: Error | null = null;
    for (let pass = 0; pass < 2; pass++) {
      let shortestRetryMs: number | null = null;
      const activeChain = modelChain.filter((m) => !exhaustedGeminiModels.has(m));
      const candidates = activeChain.length ? activeChain : modelChain;

      for (const geminiModel of candidates) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-goog-api-key": key },
              body,
              signal: AbortSignal.timeout(45_000),
            });
            if (res.status === 429 || res.status === 404 || res.status >= 500) {
              const errText = await res.text().catch(() => "");
              lastErr = new Error(`Gemini (${geminiModel}) HTTP ${res.status}: ${errText.slice(0, 200)}`);
              const isDailyCap = res.status === 429 && (/per day|free_tier_requests.*limit:\s*20|\d+h\d+m/i.test(errText));
              if (res.status === 404 || isDailyCap) {
                exhaustedGeminiModels.add(geminiModel);
                break; // skip immediately to next model in the chain
              }
              if (res.status === 429) {
                const retryMatch = /retry in\s+(\d+(?:\.\d+)?)s/i.exec(errText);
                const retryMs = retryMatch ? Math.ceil(Number(retryMatch[1]) * 1000) : 6000;
                if (shortestRetryMs == null || retryMs < shortestRetryMs) shortestRetryMs = retryMs;
                break; // try another model first before waiting on RPM backoff
              }
              if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 800 + Math.random() * 300));
                continue;
              }
              break;
            }
            if (!res.ok) {
              const errText = await res.text().catch(() => "");
              throw new Error(`Gemini (${geminiModel}) HTTP ${res.status}: ${errText.slice(0, 300)}`);
            }
            const data = (await res.json()) as {
              candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[];
              usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
            };
            const u = data.usageMetadata;
            opts.meter.add(geminiModel, {
              input_tokens: u?.promptTokenCount ?? 0,
              output_tokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
            });
            const cand = data.candidates?.[0];
            if (!cand || cand.finishReason === "SAFETY" || cand.finishReason === "PROHIBITED_CONTENT" || cand.finishReason === "RECITATION") {
              throw new ModelRefused(`Model declined this request (${cand?.finishReason ?? "empty"})`);
            }
            const rawText = (cand.content?.parts ?? []).map((p) => p.text ?? "").join("");
            const parsed = JSON.parse(stripCodeFence(rawText));
            return opts.schema.parse(parsed);
          } catch (e) {
            if (e instanceof BudgetExceeded || e instanceof ModelRefused) throw e;
            if (e instanceof SyntaxError || e instanceof z.ZodError) throw e;
            lastErr = e as Error;
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 800 + Math.random() * 300));
              continue;
            }
            break;
          }
        }
      }
      if (pass === 0 && shortestRetryMs != null) {
        await new Promise((r) => setTimeout(r, Math.min(shortestRetryMs + 500, 18_000)));
        continue;
      }
      break;
    }
    throw lastErr ?? new Error("Gemini call failed across fallback chain");
  }

  // Retry table: invalid JSON / schema mismatch gets 1 repair retry.
  try {
    return await callOnce();
  } catch (e) {
    if (e instanceof SyntaxError || e instanceof z.ZodError) {
      return await callOnce("Return strictly valid JSON matching the required schema. Do not include markdown fences or commentary.");
    }
    throw e;
  }
}

/** One structured call. Returns the parsed object or throws. */
export async function structured<S extends z.ZodType>(opts: {
  model: string;
  system: string;
  user: string;
  schema: S;
  meter: Meter;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}): Promise<z.infer<S>> {
  if (shouldUseGemini()) return structuredGemini(opts);
  opts.meter.check();
  const isOpusTier = opts.model.startsWith("claude-opus-5-5") || opts.model.startsWith("claude-sonnet-5-5");
  const res = await client().beta.messages.parse({
    model: opts.model,
    max_tokens: opts.maxTokens ?? 16000,
    // Server-side refusal fallback: if the model declines, the API re-runs on a fallback model.
    ...(isOpusTier ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    output_config: { effort: opts.effort ?? "medium", format: betaZodOutputFormat(opts.schema) },
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
  });
  opts.meter.add(res.model, res.usage);
  if (res.stop_reason === "refusal") throw new ModelRefused("Model declined this request");
  if (res.parsed_output == null) throw new Error(`No structured output (stop_reason=${res.stop_reason})`);
  return res.parsed_output as z.infer<S>;
}
