import { z } from "zod";

// The judgement calls' results. These are the contracts the graphs rely on.
export const Triage = z.object({
  path: z.enum(["quick", "full", "high_risk"]),
  reasons: z.array(z.string()).min(1).max(5),
});
export type Triage = z.infer<typeof Triage>;

// A verdict must agree with itself: ready has no questions or gaps, and not ready asks at least one
// question (Phil holds the ticket on them, so a hold with nothing to ask would stall it silently).
// `summary` is the one line Phil posts when it queues the ticket: required when ready, absent or
// empty otherwise.
export const Readiness = z
  .object({
    ready: z.boolean(),
    questions: z.array(z.string()).max(3),
    missing: z.array(z.string()),
    summary: z.string().optional(),
  })
  .refine((r) => !r.ready || (r.questions.length === 0 && r.missing.length === 0), {
    message: "ready is true but questions or missing is not empty",
  })
  .refine((r) => r.ready || r.questions.length > 0, { message: "ready is false but there are no questions" })
  .refine((r) => !r.ready || (r.summary ?? "").trim() !== "", { message: "ready is true but summary is empty" })
  .refine((r) => r.ready || (r.summary ?? "").trim() === "", { message: "ready is false but summary is not empty" });
export type Readiness = z.infer<typeof Readiness>;

export const MentionIntent = z.object({
  intent: z.enum(["pick_up", "recheck", "status", "other"]),
});
export type MentionIntent = z.infer<typeof MentionIntent>;

export const Match = z.object({
  externalId: z.string().nullable(),
  why: z.string(),
});
export type Match = z.infer<typeof Match>;

// What the model is asked for. Same fields, described for the model, but without the list caps:
// a fourth question or a sixth reason is cut off (the model is told to rank them) instead of
// failing the whole answer and paying for a retry.
export const TriageReply = z
  .object({
    path: Triage.shape.path.describe("quick, full or high_risk, as defined in the instructions."),
    reasons: z.array(z.string()).describe("1 to 5 short reasons for the path, most important first."),
  })
  .describe("The ticket's path and the reasons for it.");

export const ReadinessReply = z
  .object({
    ready: z.boolean().describe("True only when every readiness condition holds."),
    questions: z
      .array(z.string())
      .describe("At most 3 questions for the ticket's author, most important first. Empty when ready."),
    missing: z.array(z.string()).describe("A short phrase for each gap, most important first. Empty when ready."),
    summary: z
      .string()
      .optional()
      .describe("When ready: one plain line saying what Phil will build, in the ticket's own terms. Omit when not ready."),
  })
  .describe("Whether the ticket is ready to build, and what to ask when it isn't.");

export const MentionIntentReply = MentionIntent.extend({
  intent: MentionIntent.shape.intent.describe("What the comment asks Phil to do."),
}).describe("The intent of a comment that mentions Phil.");

export const MatchReply = z
  .object({
    externalId: z
      .string()
      .nullable()
      .describe("The matching candidate's externalId, copied exactly, or null when none is the same work."),
    why: z.string().describe("One or two sentences on why it is, or isn't, the same work."),
  })
  .describe("Which candidate ticket, if any, is the same work as the goal.");
