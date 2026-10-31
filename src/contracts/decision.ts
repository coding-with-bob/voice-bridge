/**
 * C5 — the router decision JSON and its log.
 *
 * The union is discriminated on `action` so that a structurally valid but
 * unexecutable decision is impossible: `continue` cannot exist without a
 * session id, `new` cannot exist without a cwd. Schema validity is necessary
 * but not sufficient — executability (does the session id exist in the pool,
 * is the cwd a real directory?) is checked separately, before side effects.
 *
 * Anything that fails either check becomes the deterministic fallback:
 * `{action: "clarify", question: <config.clarify_fallback_text>}`, logged with
 * `fallback: true`. Never a crash, never a guess.
 */
import { z } from "zod";
import { InterruptionDigestSchema } from "./playback.ts";
import { AnswerDecisionSchema, QuickLogSchema } from "./quick-answer.ts";

/** Tier-3 peek trigger: the model is torn between these sessions. */
export const CandidateSchema = z.object({
  session_id: z.string().min(1),
  reason: z.string(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

const candidates = z.array(CandidateSchema).optional();

/**
 * The exchange id of the dispatch this decision supersedes, when the person said it went to
 * the wrong place. Identification is semantic, not positional: the router is shown the
 * recent exchanges with their ids and names the one the utterance means — "az előző" is the
 * latest listed, "the invoice request" is matched by content. A correction that cannot say
 * *which* exchange it corrects is a clarify, never a guess; the id offered must exist, which
 * the executability check enforces like every other address.
 */
const corrects = z.string().min(1).optional();

/**
 * This decision is the answer to the question a parked request is still waiting on.
 *
 * A park reached no session, so it has no exchange id and `corrects` cannot name it — the
 * same reason a clarify carries none. The flag says only "the utterance I just routed was
 * the answer to that question"; which park it means is never ambiguous, because exactly one
 * is ever offered. The router writes the park's own timestamp into the log from that.
 *
 * Deliberately the model's call rather than an inference from "something was dispatched":
 * a park is an open question, not a bias, and an unrelated request spoken inside the window
 * must leave it standing. Getting it wrong in the other direction costs nothing — the park
 * expires with the follow-up window either way.
 */
const resolvesPark = z.boolean().optional();

/** This decision answers or continues the pending visual request named in the prompt. */
const resolvesVisual = z.boolean().optional();

/**
 * Whether this request starts the work over or carries the thread on.
 *
 * It only ever matters when the target is already saturated, and there it decides
 * everything: a fresh invocation of a recurring workflow has nothing to lose by moving to a
 * clean session, while a genuine follow-up would be answered wrongly — or not at all —
 * anywhere but in the conversation that holds its subject.
 *
 * Optional, and its absence means `follow-up`. That asymmetry is deliberate: guessing
 * "follow-up" wrongly costs a compaction's latency, guessing "invocation" wrongly costs a
 * wrong answer, and only one of those is recoverable by waiting.
 */
export const RequestKindSchema = z.enum(["invocation", "follow-up"]);
export type RequestKind = z.infer<typeof RequestKindSchema>;

export const ContinueDecisionSchema = z.object({
  action: z.literal("continue"),
  session_id: z.string().min(1),
  /** The utterance cleaned into a request for the target session. */
  request: z.string().min(1),
  /** One short sentence spoken back immediately, before the work starts. */
  ack: z.string().min(1),
  /** Starts the work over, or carries the thread on. Read only when the target is full. */
  request_kind: RequestKindSchema.optional(),
  corrects,
  resolves_park: resolvesPark,
  resolves_visual: resolvesVisual,
  candidates,
});

/** The set Claude Code's `--effort` accepts; a value outside it is not a decision. */
export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const NewDecisionSchema = z.object({
  action: z.literal("new"),
  /** Placement: an existing directory the new session is born in. */
  cwd: z.string().min(1),
  request: z.string().min(1),
  ack: z.string().min(1),
  /**
   * The model this session is born on, when the utterance asked for one by name. Optional:
   * absent means the configured default, which is the answer almost every time.
   *
   * It exists on `new` alone, and that is not an omission. Omnigent persists
   * `terminal_launch_args` onto the session and relaunches with them, so a revived session
   * comes back on the model it was born with — there is no continuing a session differently.
   *
   * Like `cwd`, it is offered as a closed vocabulary and checked for membership before the
   * session is created; the schema only says the shape is right.
   */
  model: z.string().min(1).optional(),
  effort: EffortSchema.optional(),
  corrects,
  resolves_park: resolvesPark,
  resolves_visual: resolvesVisual,
  candidates,
});

/**
 * "No, that was wrong" with nowhere named to put it instead. The repair runs and nothing is
 * dispatched — distinct from `clarify`, which asks a question and leaves the mistake standing.
 * Even an undo has to say which exchange it undoes; an unidentifiable one is a clarify.
 */
export const UndoDecisionSchema = z.object({
  action: z.literal("undo"),
  corrects: z.string().min(1),
  ack: z.string().min(1),
});

export const ClarifyDecisionSchema = z.object({
  action: z.literal("clarify"),
  /** Spoken back; the pool is left untouched. */
  question: z.string().min(1),
  candidates,
  resolves_visual: resolvesVisual,
});

/**
 * The contractual reach-back trigger. The router greps the full spoken ledger
 * for `query`, adds the matching sessions to the context and re-asks once;
 * a second lookup in the same invocation becomes the deterministic fallback.
 */
export const LookupLedgerDecisionSchema = z.object({
  action: z.literal("lookup_ledger"),
  query: z.string().min(1),
  candidates,
});

export const RouterDecisionSchema = z.discriminatedUnion("action", [
  ContinueDecisionSchema,
  NewDecisionSchema,
  ClarifyDecisionSchema,
  LookupLedgerDecisionSchema,
  UndoDecisionSchema,
]);
export type RouterDecision = z.infer<typeof RouterDecisionSchema>;
export type ContinueDecision = z.infer<typeof ContinueDecisionSchema>;
export type NewDecision = z.infer<typeof NewDecisionSchema>;
export type ClarifyDecision = z.infer<typeof ClarifyDecisionSchema>;
export type LookupLedgerDecision = z.infer<typeof LookupLedgerDecisionSchema>;
export type UndoDecision = z.infer<typeof UndoDecisionSchema>;

/**
 * What the log records as acted on: the router's own vocabulary, plus the quick path's direct
 * answer (C8). Deliberately a separate union rather than a sixth member of
 * `RouterDecisionSchema` — the model never gets to say `answer`, but the log has to be able to.
 */
export const LoggedDecisionSchema = z.discriminatedUnion("action", [
  ...RouterDecisionSchema.options,
  AnswerDecisionSchema,
]);
export type LoggedDecision = z.infer<typeof LoggedDecisionSchema>;

/**
 * Candidates are a request to look closer before committing to an address. An action that
 * addresses nothing — an undo — has nothing to be torn between, so it carries none.
 */
export function candidatesOf(decision: RouterDecision): Candidate[] {
  return "candidates" in decision ? (decision.candidates ?? []) : [];
}

/** The exchange id this decision undoes before doing anything of its own, if any. */
export function correctionTarget(decision: RouterDecision): string | null {
  if (decision.action === "undo") return decision.corrects;
  if (decision.action === "continue" || decision.action === "new") {
    return decision.corrects ?? null;
  }
  return null;
}

export type DecisionParseResult =
  | { ok: true; decision: RouterDecision }
  | { ok: false; reason: string };

/** Validate model output without throwing — the caller routes failures to the fallback. */
export function parseRouterDecision(raw: unknown): DecisionParseResult {
  const result = RouterDecisionSchema.safeParse(raw);
  if (result.success) return { ok: true, decision: result.data };
  const reason = result.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  return { ok: false, reason };
}

/**
 * The branch the saturation ladder did *not* take, stored addressably.
 *
 * Not prose about a road not travelled: enough to execute. When the person overturns the
 * choice — "ne, inkább a régiben" — the next invocation is shown this alongside the
 * exchange it belongs to, and routes to it through the same `corrects` machinery every
 * other correction uses. A description alone would leave that utterance re-deriving an
 * address the router already knew and threw away.
 */
export const SaturationAlternativeSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("continue"),
    /** The saturated session the request would have gone to untouched. */
    session_id: z.string().min(1),
    /** One line, in the person's own terms, for when it has to be offered out loud. */
    spoken: z.string().min(1),
  }),
  z.object({
    action: z.literal("new"),
    /** Where the fresh session would have been born. */
    cwd: z.string().min(1),
    spoken: z.string().min(1),
  }),
]);
export type SaturationAlternative = z.infer<typeof SaturationAlternativeSchema>;

/**
 * What the fill measurement was, and what it changed.
 *
 * Present only when saturation actually influenced the decision, so its absence is the
 * ordinary case rather than a missing field. `ratio` is stored next to its two operands
 * because a threshold argued about later needs the numbers, not just the verdict — and
 * because the window is per session, so a bare ratio cannot be re-derived.
 */
export const SaturationSchema = z.object({
  /** The session that was measured — not necessarily the one that was dispatched to. */
  session_id: z.string().min(1),
  tokens: z.number().nonnegative(),
  window: z.number().positive(),
  ratio: z.number().nonnegative(),
  /** Whether the number came from the pool's own counters or from the transcript. */
  source: z.enum(["pool", "transcript"]),
  /** Which threshold it crossed. `clear` never reaches the log — it changed nothing. */
  band: z.enum(["soft", "hard"]),
  /** What the router did about it, named as one of the ladder's branches and nothing else. */
  outcome: z.enum([
    "diverted-to-new",
    "compacted-then-continued",
    "clarified",
    "unchanged",
  ]),
  rejected: SaturationAlternativeSchema,
});
export type Saturation = z.infer<typeof SaturationSchema>;

/**
 * What the permission guard did to a `continue` whose target would stop to ask for
 * approvals — a session born outside the bridge, without `bypassPermissions` on its launch
 * args. Present only when the guard acted; its absence is the ordinary case. The session
 * id is the target the router chose, recorded because the rewritten decision no longer
 * names it: a divert's entry says `new`, a park's says `clarify`, and the audit question
 * is always "kept away from *which* session, and why".
 */
export const PermissionGuardSchema = z.object({
  session_id: z.string().min(1),
  outcome: z.enum(["diverted-to-new", "parked"]),
});
export type PermissionGuard = z.infer<typeof PermissionGuardSchema>;

/**
 * One line per invocation in `~/bob/logs/route-decisions.jsonl`.
 * The `executed: true` entries double as the dispatch half of C2's recency derivation.
 */
export const DecisionLogEntrySchema = z
  .object({
    ts: z.iso.datetime(),
    /** The utterance as it arrived, before cleaning. */
    utterance: z.string(),
    /** Human-readable one-liner of the context the model saw — for later forensics. */
    context_digest: z.string(),
    /**
     * The decision that was acted on (post-fallback), or null if nothing parseable came back.
     * An `answer` here was written by the quick path; the router model was never asked.
     */
    decision: LoggedDecisionSchema.nullable(),
    /**
     * What the model actually answered, when something rewrote it before the dispatch — the
     * permission guard, the saturation ladder, or a failed delivery falling back.
     *
     * Present only on the entries where the two differ, so a grep for this field finds exactly
     * the interventions. It is not tidiness: `decision` alone cannot answer "why did this
     * park rather than divert", because a park's entry says `clarify` and has lost the
     * `request_kind` the branch turned on. That question was asked of a live log on
     * 2026-08-31 and could only be answered by re-querying the pool for a workspace.
     */
    decision_as_routed: RouterDecisionSchema.optional(),
    latency_ms: z.number().nonnegative(),
    model: z.string(),
    /**
     * The session the utterance was actually delivered to: the existing one for `continue`,
     * the freshly created one for `new`, null when nothing was dispatched. C2 derives "most
     * recent interaction" from these entries, and for a `new` decision the target only exists
     * after createSession returns — so it has to be recorded here rather than read off `decision`.
     */
    target_session_id: z.string().nullable(),
    /** Whether the action was actually carried out (a dispatch happened). */
    executed: z.boolean(),
    /**
     * The `pending_id` the server minted for this dispatch, when it gave one. A correction
     * reads it back to ask the only question that decides whether interrupting is safe: has
     * this message started, or is it still queued behind work that has nothing to do with it?
     */
    pending_id: z.string().nullable().optional(),
    /**
     * How the request reached the session: posted as a message, or given as the answer to an
     * AskUserQuestion dialog the session was parked on. Recorded so a misread spoken answer —
     * the trigger for revisiting that path — can be found. Absent when nothing was dispatched.
     */
    delivery: z.enum(["message", "answer"]).optional(),
    /**
     * The target's pool status the moment this was dispatched ("idle", "running", …, or
     * "new" for a session this decision created). Recorded because it cannot be inferred
     * later: a queued message drains into a *foreign* turn at its first tool boundary
     * (measured 2026-08-17 — 3s in, turn still running), so "drained + busy" proves nothing
     * about whose turn is running. Whether an interrupt is safe is decided by this fact.
     */
    target_status_at_dispatch: z.string().optional(),
    /** This decision undid the previous dispatch first; the repair's outcome is recorded with it. */
    correction: z
      .object({
        /** The dispatch that was undone. */
        of_session_id: z.string().nullable(),
        /** Its decision-log timestamp — the durable identity behind the per-invocation exchange id. */
        of_ts: z.string().optional(),
        /** What the repair could actually do — the C5 record of a misroute. */
        outcome: z.enum([
          "deleted",
          "interrupted",
          "queued-not-withdrawable",
          "foreign-turn",
          "left-asleep",
          "cannot-verify",
          "already-finished",
          "nothing-to-undo",
        ]),
      })
      .optional(),
    /**
     * The barge-in the router saw when it decided (C7). Recorded whenever a fresh record was
     * in the context — including when the model routed elsewhere anyway, because "the bias
     * was there and it went somewhere else" is exactly what a later audit needs to see.
     */
    interruption: InterruptionDigestSchema.optional(),
    /**
     * The context-fill reading that influenced this decision, when one did. Absent on every
     * ordinary dispatch: a session with room changes nothing and records nothing.
     */
    saturation: SaturationSchema.optional(),
    /**
     * The permission guard's intervention, when one happened. Absent on every ordinary
     * dispatch: a bypass-born target changes nothing and records nothing.
     */
    permission_guard: PermissionGuardSchema.optional(),
    /**
     * The timestamp of the parked request this decision answered — the park's own log entry.
     * Written when the model set `resolves_park` and a park was actually standing; the
     * derivation reads it back to stop offering that park, which is why it is an address
     * rather than a bare boolean.
     */
    resolves_park: z.string().min(1).optional(),
    /** Marker only: no image bytes. `origin_ts` survives a chain of clarifying questions. */
    visual: z.object({ change_count: z.number().int().positive(), origin_ts: z.iso.datetime() }).optional(),
    /** The original visual clarification this dispatched answer consumed. */
    resolves_visual: z.iso.datetime().optional(),
    /** `continue` to a session inactive beyond the candidate window. */
    reachback: z.boolean(),
    /** Why that session: the model's own reason, or the ledger query that surfaced it. */
    reachback_reason: z.string().optional(),
    /** A tier-3 transcript peek round happened. */
    peeked: z.boolean(),
    /** The deterministic fallback fired (schema, timeout, error or executability failure). */
    fallback: z.boolean(),
    /** Why the fallback fired — present only when `fallback` is true. */
    fallback_reason: z.string().optional(),
    /**
     * What the quick path saw (C8), whenever it was tried: on an `answer` entry, how the
     * utterance got there; on a routed entry, that it was tried and abandoned, and why. Absent
     * when the quick path never ran — the code gate skipped it.
     */
    quick: QuickLogSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    // A direct answer reached no session. Recorded as executed, it would become the dispatch
    // half of C2's recency derivation and point "most recent" at nothing.
    const answered = entry.decision?.action === "answer";
    if (answered && (entry.executed || entry.target_session_id !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["decision"],
        message: "an answer is sessionless: executed false, target_session_id null",
      });
    }
    // The quick record has to agree with the decision: an answer came through the quick path
    // and was not abandoned; anything else that carries a record is where it was abandoned.
    if (answered && (entry.quick === undefined || entry.quick.outcome !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["quick"],
        message: "an answer entry records the quick path it came through, not an abandoned one",
      });
    }
    if (!answered && entry.quick !== undefined && entry.quick.outcome !== "routed") {
      ctx.addIssue({
        code: "custom",
        path: ["quick"],
        message: "a quick record on a routed entry must say the quick path was abandoned",
      });
    }
  });
export type DecisionLogEntry = z.infer<typeof DecisionLogEntrySchema>;
