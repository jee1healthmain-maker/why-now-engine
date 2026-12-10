import { NextResponse } from "next/server";
import { z } from "zod";
import { writeFeedback } from "@/lib/ledger";
import type { FeedbackEntry } from "@/lib/types";

// Company-level privacy guard (DPDP/GDPR): block personal email addresses and phone numbers in notes or drafts.
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_CANDIDATE_RE = /\+?\d[\d\s().-]{8,}\d/g;

function containsPersonalContact(text: string | undefined): boolean {
  if (!text) return false;
  if (EMAIL_RE.test(text)) return true;
  const matches = text.match(PHONE_CANDIDATE_RE) ?? [];
  return matches.some((m) => (m.match(/\d/g)?.length ?? 0) >= 9);
}

const FeedbackSchema = z
  .object({
    run_id: z.string().trim().min(1, "run_id is required").max(100),
    company: z.string().trim().min(1, "company is required").max(200),
    kind: z.enum(["lead", "review", "draft", "outcome"]),
    decision: z.enum(["accept", "reject", "approve", "demo_booked", "replied", "no_reply"]),
    note: z.string().trim().max(500).optional(),
    draft: z.string().trim().max(2000).optional(),
  })
  .superRefine((val, ctx) => {
    const allowed: Record<typeof val.kind, readonly string[]> = {
      lead: ["accept", "reject"],
      review: ["accept", "reject"],
      draft: ["approve"],
      outcome: ["demo_booked", "replied", "no_reply"],
    };
    if (!allowed[val.kind].includes(val.decision)) {
      ctx.addIssue({
        code: "custom",
        path: ["decision"],
        message: `decision "${val.decision}" is not valid for kind "${val.kind}"`,
      });
    }
    if (val.kind === "draft" && !val.draft) {
      ctx.addIssue({
        code: "custom",
        path: ["draft"],
        message: "draft text is required when approving a draft",
      });
    }
  });

export async function POST(req: Request) {
  const raw = await req.json().catch(() => null);
  const parsed = FeedbackSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid feedback payload" }, { status: 400 });
  }

  const data = parsed.data;
  if (containsPersonalContact(data.note) || containsPersonalContact(data.draft)) {
    return NextResponse.json(
      { error: "Company-level data only: remove email addresses or phone numbers before saving." },
      { status: 400 },
    );
  }

  const entry: FeedbackEntry = {
    recorded_at: new Date().toISOString(),
    run_id: data.run_id,
    company: data.company,
    kind: data.kind,
    decision: data.decision,
    ...(data.note ? { note: data.note } : {}),
    ...(data.draft ? { draft: data.draft } : {}),
  };

  try {
    await writeFeedback(entry);
    return NextResponse.json({ ok: true, entry });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message || "Could not write feedback" }, { status: 500 });
  }
}
