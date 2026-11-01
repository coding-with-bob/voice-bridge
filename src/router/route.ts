/**
 * `bob route` — one utterance in, one dispatch out, then exit.
 *
 * No daemon and no SSE: the router decides, delivers, acknowledges and dies. Watching for
 * the result is the session's job — it speaks for itself through `bobsay`.
 *
 * The invariant that shapes the error handling: **the router never guesses and never
 * crashes into silence.** A model that times out, answers nonsense, names a session that
 * does not exist, or a dispatch that fails — all of them land on the same deterministic
 * fallback, which is a spoken question, logged with its reason. The only failures that stay
 * hard are setup failures (no pool, no convention), because those need a human, not a retry.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { BobPaths } from "../config/load.ts";
import type { BobConfig } from "../contracts/config.ts";
import type { RouterDecision, DecisionLogEntry, LoggedDecision } from "../contracts/decision.ts";
import type { AnswerDecision, QuickLog } from "../contracts/quick-answer.ts";
import type { SpokenLogEntry } from "../contracts/spoken-log.ts";
import { candidatesOf, correctionTarget, parseRouterDecision } from "../contracts/decision.ts";
import type { OmnigentClient } from "../omnigent/client.ts";
import type { PoolSession } from "../omnigent/parse.ts";
import type { ProjectDir } from "./projects.ts";
import { acquireLock, type LockOptions } from "../say/lock.ts";
import {
  addressableIds,
  buildContext,
  buildLedgerMatches,
  type RoutingContext,
} from "./context.ts";
import { appendDecisionEntry, dispatchEvents, readDecisionEntries } from "./decision-log.ts";
import { checkExecutable, executeDecision, normalizeDecision } from "./execute.ts";
import { planForSaturation, type SaturationPlan } from "./ladder.ts";
import { planForPermission, type LaunchArgsReading, type PermissionPlan } from "./permission-guard.ts";
import { readFill, type Fill } from "./saturation.ts";
import { spawnCompactWatch } from "./compact-watch-spawn.ts";
import { grepSpokenLedger, readSpokenEntries } from "./ledger.ts";
import { fetchPeekExtracts, PEEK_CANDIDATE_LIMIT } from "./peek.ts";
import {
  disregardTextFor,
  repairPrevious,
  UNWITHDRAWN,
  WITHDRAWN,
  type RepairOutcome,
  type RepairResult,
} from "./repair.ts";
import { extractJson, type ModelCall } from "./model.ts";
import { buildUserPrompt, SYSTEM_PROMPT } from "./prompt.ts";
import { interruptionNote } from "./convention.ts";
import { readLatestInterruption } from "../say/interruptions.ts";
import { clearPauseMarker } from "../say/pause.ts";
import { ClipboardImageError } from "../visual/clipboard.ts";
import { codeGate, jevGate, quickLogFor, type JevHistory } from "./quick/gate.ts";
import type { JevResult, JevState } from "./quick/jev.ts";
import { quickAnswer, spokenAnswer } from "./quick/answer.ts";

/** Own-tool sessions run without approval friction, per D10. */
export const PERMISSION_MODE = "bypassPermissions";
const MODEL_TIMEOUT_MS = 45_000;
/** Initial ask, plus at most one ledger-lookup round and one peek round. */
const MAX_MODEL_ROUNDS = 3;
const DECISION_HISTORY_LIMIT = 200;

/** A setup problem a human has to fix: routing cannot proceed and a retry will not help. */
export class RouteError extends Error {
  override name = "RouteError";
}

export interface RouteDeps {
  client: Pick<
    OmnigentClient,
    | "listSessions"
    | "postMessage"
    | "createSession"
    | "sessionItems"
    | "interrupt"
    | "deleteSession"
    | "sessionState"
    | "compactSession"
    | "answerQuestion"
  >;
  config: BobConfig;
  paths: BobPaths;
  modelCall: ModelCall;
  conventionText: string;
  projectsRoot: string;
  projectDirs: ProjectDir[];
  /**
   * Speaks one sentence out loud; sessionless, so the recency derivation ignores it. It must
   * speak **pause-exempt** (C7c): the ack is the event the quiet window is waiting for, so an
   * ack queued behind its own pause would never be heard and the window would only end at its
   * deadline.
   */
  speak: (text: string) => Promise<void>;
  warn?: (message: string) => void;
  now?: () => Date;
  /** Decide and log, but touch neither the pool nor the speakers. */
  dryRun?: boolean;
  /** Clipboard image marker for a visual take; the routing model sees only speech. */
  imageChangeCount?: number;
  /** Rechecked at the dispatch boundary, after model latency. */
  assertImageAvailable?: (changeCount: number) => void;
  lockOptions?: LockOptions;
  /**
   * How full a session is. Injected so a regression row can declare a candidate's fill
   * outright rather than staging a transcript on disk to imply one; the CLI passes the real
   * reader. Absent means nothing is measured, which routes exactly as it always did.
   */
  fillOf?: (session: PoolSession) => Fill | null;
  /**
   * Starts the detached watch that checks a compaction actually finished. Injected for the
   * same reason: a row asserts that a watch was asked for without spawning a process.
   */
  startCompactWatch?: typeof spawnCompactWatch;
  /**
   * The quick path (C8): the classifier and the answerer. Absent means the quick path is not
   * wired, and every utterance goes to the router exactly as it did before it existed — which
   * is what a caller that has no business answering directly (a test, a probe) wants.
   */
  quick?: QuickDeps;
}

export interface QuickDeps {
  /** One Jev call; the CLI passes `askJev`. Failures come back as results, not throws. */
  askJev: (state: JevState) => Promise<JevResult>;
  /** The answerer's call — `claudeCliCall` in production, the router's own launcher. */
  answerCall: ModelCall;
}

export interface RouteResult {
  /** What was acted on: a router decision, or the quick path's direct answer. */
  decision: LoggedDecision;
  executed: boolean;
  target_session_id: string | null;
  fallback: boolean;
  fallback_reason?: string;
  /** A `continue` to a session the candidate window had hidden. */
  reachback: boolean;
  reachback_reason?: string;
  /** A tier-3 transcript peek round happened. */
  peeked: boolean;
  /** What was said out loud (or would have been, on a dry run). */
  spoken: string;
  /** Present when this decision undid an earlier dispatch; mirrors the log entry. */
  correction?: { of_session_id: string | null; of_ts?: string; outcome: RepairOutcome };
  /** The fill reading that influenced this decision, when one did; mirrors the log entry. */
  saturation?: DecisionLogEntry["saturation"];
  /** The session a compaction was asked for before the dispatch, when one was. */
  compacted?: string | null;
  /** The permission guard's intervention, when one happened; mirrors the log entry. */
  permission_guard?: DecisionLogEntry["permission_guard"];
  /** The quick path's record, when it ran; mirrors the log entry. */
  quick?: QuickLog;
  latency_ms: number;
  context_digest: string;
}

export async function route(utterance: string, deps: RouteDeps): Promise<RouteResult> {
  const now = deps.now ?? (() => new Date());
  const lock = await acquireLock(join(deps.config.home_dir, "state", "route.lock"), {
    ...deps.lockOptions,
  });
  try {
    return await routeUnderLock(utterance, deps, now);
  } finally {
    lock.release();
  }
}

async function routeUnderLock(
  utterance: string,
  deps: RouteDeps,
  now: () => Date,
): Promise<RouteResult> {
  const { context: baseContext, sessions, decisions, spoken: spokenLog } = await gatherContext(deps, now());
  // A new visual capture supersedes any older unanswered visual clarification. Showing
  // both would let the model pair the old request text with the new clipboard image.
  const routingContext = deps.imageChangeCount === undefined
    ? baseContext : { ...baseContext, pending_visual: null };

  // The quick path runs first and can only answer or step aside: nothing it does reaches a
  // session, and whatever it abandons, the router below decides as if it had never run.
  const quick = await tryQuickPath(utterance, routingContext, { decisions, spoken: spokenLog }, deps, now);
  if (quick.kind === "answered") return answerDirectly(utterance, routingContext, quick, deps, now);
  const quickRecord = quick.kind === "abandoned" ? quick.record : null;

  const attempt = await decide(utterance, routingContext, sessions, deps, now());
  const context = attempt.context;

  let decision = attempt.decision;
  // What the model answered, kept before anything can rewrite it. The guard, the ladder and
  // a failed dispatch all replace `decision` in place, and each replacement destroys the
  // field the branch turned on — so the log would otherwise be unable to say why.
  const asRouted = attempt.decision;
  const inheritedVisual =
    deps.imageChangeCount === undefined &&
    (asRouted.action === "new" || asRouted.action === "continue" || asRouted.action === "clarify") &&
    asRouted.resolves_visual === true
      ? baseContext.pending_visual ?? null
      : null;
  const effectiveImageChangeCount = deps.imageChangeCount ?? inheritedVisual?.changeCount;
  let fallback = attempt.fallbackReason !== undefined;
  let fallbackReason = attempt.fallbackReason;
  let executed = false;
  let targetSessionId: string | null = null;
  let pendingId: string | null = null;
  let delivery: "message" | "answer" | null = null;
  let repair: RepairResult | null = null;
  let plan: SaturationPlan | null = null;
  let permission: PermissionPlan | null = null;

  if (!fallback && deps.dryRun !== true) {
    try {
      // The repair runs first and on its own: undoing the mistake must not depend on the
      // re-route succeeding, and the person asked for the undo either way. Which dispatch
      // is undone is the decision's to say — the exchange id resolves to a log entry, and
      // an id that resolves to nothing was already rejected by the executability check.
      const corrects = correctionTarget(decision);
      if (corrects !== null) {
        repair = await repairPrevious(resolveExchange(context, decisions, corrects), decisions, {
          client: deps.client,
          windowMs: deps.config.correction_window_min * 60_000,
          now,
          disregardText: disregardTextFor,
        });
      }
      // Whether the target would run this unattended at all is decided first: a session
      // born outside the bridge (no bypassPermissions on its launch args) parks on its
      // first permission prompt, silently, and no amount of room in its context helps.
      if (decision.action === "continue") {
        const guard = planForPermission({
          decision,
          reading: await launchArgsOf(decision.session_id, deps),
          context,
          placement: { projectsRoot: deps.projectsRoot, homeDir: deps.config.home_dir },
          texts: {
            diverted: deps.config.permission_diverted_text,
            parked: deps.config.permission_parked_text,
          },
        });
        decision = guard.decision;
        permission = guard;
      }

      // How full the target already is decides whether it can take this at all. Measured
      // before the dispatch and never after: a reading taken afterwards would describe a
      // context this very request had already grown.
      plan = planForSaturation({
        decision,
        context,
        placement: { projectsRoot: deps.projectsRoot, homeDir: deps.config.home_dir },
        texts: {
          diverted: deps.config.saturation_diverted_text,
          compacted: deps.config.saturation_compacted_text,
        },
      });
      decision = plan.decision;

      if (plan.compact !== null && !(await canCompact(plan.compact, deps))) {
        // A sleeping session cannot be compacted: the runner relaunches its pane empty, so
        // `/compact` finds nothing to compact and Claude Code refuses it — while the API
        // still answers 200 (measured 2026-08-30). Delivering the request anyway would
        // replay the full history and land it on exactly the context that has no room.
        // Neither remaining option is ours to choose, so the person is asked.
        decision = { action: "clarify", question: deps.config.saturation_asleep_text };
        plan = { ...plan, compact: null, saturation: clarifiedInstead(plan), ackSuffix: null };
      }

      if (plan.compact !== null) {
        // Asked for, not waited on. The control event returns on delivery, and the message
        // posted straight after waits in Claude Code's own composer queue until compaction
        // ends (measured 2026-08-30). Whether it *finished* is the detached watch's
        // question — this one only has to fail loudly if the request was refused outright,
        // because a compaction that never started leaves the request facing a full context.
        await deps.client.compactSession(plan.compact);
      }

      const outcome = await executeDecision(decision, {
        client: deps.client,
        conventionText: deps.conventionText,
        permissionMode: PERMISSION_MODE,
        sessionModel: deps.config.session_model,
        sessionEffort: deps.config.session_effort,
        ownerName: deps.config.owner_name,
        interruptionNote: noteForInterrupted(decision, context),
        ...(effectiveImageChangeCount === undefined ? {} : { imageChangeCount: effectiveImageChangeCount }),
        ...(effectiveImageChangeCount === undefined || deps.assertImageAvailable === undefined
          ? {} : { assertImageAvailable: () => deps.assertImageAvailable!(effectiveImageChangeCount) }),
      });
      executed = outcome.executed;
      targetSessionId = outcome.targetSessionId;
      pendingId = outcome.pendingId;
      delivery = outcome.delivery;
    } catch (error) {
      if (error instanceof ClipboardImageError) throw error;
      // The decision was sound; delivering it was not. Same fallback, honest reason. A
      // refused compaction lands here too, and must: the request would otherwise be
      // delivered to the full context the compaction was meant to make room in.
      decision = fallbackDecision(deps.config);
      fallback = true;
      fallbackReason = `dispatch failed: ${describe(error)}`;
      plan = plan === null ? null : { ...plan, saturation: clarifiedInstead(plan), ackSuffix: null };
    }
  }

  const spoken = withPermissionNote(
    withSaturationNote(spokenWithRepair(spokenTextOf(decision), repair, deps.config), plan),
    permission,
  );
  const reach = describeReachback(decision, targetSessionId, attempt);
  const resolvedPark =
    context.parked !== null &&
    (asRouted.action === "continue" || asRouted.action === "new") &&
    asRouted.resolves_park === true
      ? context.parked.ts
      : null;

  const entryTs = now().toISOString();
  const entry: DecisionLogEntry = {
    ts: entryTs,
    utterance,
    context_digest: context.digest,
    decision,
    latency_ms: attempt.latencyMs,
    model: deps.config.router_model,
    target_session_id: targetSessionId,
    executed,
    ...(effectiveImageChangeCount === undefined ? {} : {
      visual: {
        change_count: effectiveImageChangeCount,
        origin_ts: inheritedVisual?.originTs ?? entryTs,
      },
    }),
    ...(executed && inheritedVisual !== null ? { resolves_visual: inheritedVisual.originTs } : {}),
    pending_id: pendingId,
    ...(delivery === null ? {} : { delivery }),
    ...(executed ? { target_status_at_dispatch: targetStatusAtDispatch(decision, context) } : {}),
    ...(repair === null
      ? {}
      : {
          correction: {
            of_session_id: repair.sessionId,
            ...(repair.ofTs === undefined ? {} : { of_ts: repair.ofTs }),
            outcome: repair.outcome,
          },
        }),
    // Recorded whenever the router saw one — including when it routed elsewhere anyway.
    ...(context.interruption === null
      ? {}
      : {
          interruption: {
            ts: context.interruption.ts,
            session_id: context.interruption.session_id,
            answer_id: context.interruption.answer_id,
            interrupted_text: context.interruption.interrupted_text,
          },
        }),
    ...(sameDecision(asRouted, decision) ? {} : { decision_as_routed: asRouted }),
    // The model's own statement that this answered the standing park, resolved to that
    // park's address. A claim with nothing standing is dropped rather than refused: it
    // addresses nothing, so there is nothing for it to get wrong.
    ...(resolvedPark === null ? {} : { resolves_park: resolvedPark }),
    ...(plan?.saturation == null ? {} : { saturation: plan.saturation }),
    ...(permission?.record == null ? {} : { permission_guard: permission.record }),
    reachback: reach.reachback,
    ...(reach.reason === undefined ? {} : { reachback_reason: reach.reason }),
    peeked: attempt.peeked,
    fallback,
    ...(fallbackReason === undefined ? {} : { fallback_reason: fallbackReason }),
    ...(quickRecord === null ? {} : { quick: quickRecord }),
  };
  appendDecisionEntry(deps.paths.decisionLog, entry);

  // Only after the entry is on disk: the watch writes its own line against this one's ts,
  // and a watch that outran its own dispatch would record against nothing.
  if (executed && plan?.compact != null && plan.saturation != null && deps.dryRun !== true) {
    (deps.startCompactWatch ?? spawnCompactWatch)({
      sessionId: plan.compact,
      before: plan.saturation,
      omnigentUrl: deps.config.omnigent_url,
      decisionLogPath: deps.paths.decisionLog,
      failedText: deps.config.saturation_compact_failed_text,
      ofTs: entry.ts,
    });
  }

  // The ack plays after the entry is on disk: a long playback queue may hold the lock for
  // minutes, and the next routing reads its context from the log, not from this process.
  await speakThenLiftPause(spoken, "ack", deps);

  return {
    decision,
    executed,
    target_session_id: targetSessionId,
    fallback,
    ...(fallbackReason === undefined ? {} : { fallback_reason: fallbackReason }),
    reachback: reach.reachback,
    ...(reach.reason === undefined ? {} : { reachback_reason: reach.reason }),
    peeked: attempt.peeked,
    spoken,
    ...(repair === null
      ? {}
      : {
          correction: {
            of_session_id: repair.sessionId,
            ...(repair.ofTs === undefined ? {} : { of_ts: repair.ofTs }),
            outcome: repair.outcome,
          },
        }),
    ...(plan?.saturation == null ? {} : { saturation: plan.saturation }),
    ...(plan?.compact == null ? {} : { compacted: plan.compact }),
    ...(permission?.record == null ? {} : { permission_guard: permission.record }),
    ...(quickRecord === null ? {} : { quick: quickRecord }),
    latency_ms: attempt.latencyMs,
    context_digest: context.digest,
  };
}

/**
 * Speak, then end the quiet window — for the ack and the direct answer alike.
 *
 * Skipped on a dry run. The spoken line is expendable: by now the entry is on disk and any
 * dispatch has happened. Lifting the pause is not — the window `bob hush` opened at the PTT
 * press ends here whatever happened to the speech (C7c), because a queue left muted until the
 * deadline is the barge-in feature turning into a mute button.
 */
async function speakThenLiftPause(text: string, what: "ack" | "answer", deps: RouteDeps): Promise<void> {
  try {
    if (deps.dryRun !== true) {
      try {
        await deps.speak(text);
      } catch (error) {
        (deps.warn ?? console.error)(`bob route: could not speak the ${what}: ${describe(error)}`);
      }
    }
  } finally {
    clearPauseMarker(deps.config.home_dir);
  }
}

type QuickAttempt =
  /** Not wired, or the code gate skipped it: nothing was asked and nothing is recorded. */
  | { kind: "not-tried" }
  | { kind: "answered"; answer: string; record: QuickLog; latencyMs: number }
  /** Tried and given up on; the record says why, on the ordinary entry. */
  | { kind: "abandoned"; record: QuickLog };

/**
 * Stages one to three of the quick path: the code gate, then the classifier unless the
 * keyword forced it, then the answerer.
 *
 * Bounded and unbreakable, because the router waits on it for every utterance. The classifier
 * cannot cost more than its 1.5 s budget (the gate holds it) and the answerer not more than
 * its 20 s (it holds its own); both return failures rather than throwing, and anything that
 * throws regardless lands in the catch below as a reason. "Never crash into silence" applies
 * to an optimisation first of all.
 */
async function tryQuickPath(
  utterance: string,
  context: RoutingContext,
  history: JevHistory,
  deps: RouteDeps,
  now: () => Date,
): Promise<QuickAttempt> {
  const quick = deps.quick;
  if (quick === undefined) return { kind: "not-tried" };

  let record: QuickLog | null = null;
  try {
    // A capture arriving with this utterance is the caller's fact, not the context's: the
    // router has just cleared the pending visual for exactly that case.
    const gate = codeGate({ context, utterance, visualCapture: deps.imageChangeCount !== undefined });
    if (gate.path === "skip") return { kind: "not-tried" };

    let question: string;
    if (gate.path === "keyword") {
      record = { via: "keyword" };
      question = gate.utterance;
    } else {
      record = quickLogFor(
        await jevGate({ context, utterance, now: now(), history, ask: quick.askJev }),
      );
      if (record.outcome !== undefined) return { kind: "abandoned", record };
      question = utterance;
    }

    const answer = await quickAnswer({
      utterance: question,
      now: now(),
      model: deps.config.quick_answer_model,
      modelCall: quick.answerCall,
    });
    if (answer.kind === "route") return { kind: "abandoned", record: abandoned(record, answer.reason) };
    return { kind: "answered", answer: answer.text, record, latencyMs: answer.latency_ms };
  } catch (error) {
    const reason = `quick path failed: ${describe(error)}`;
    (deps.warn ?? console.error)(`bob route: ${reason}`);
    // Before the gate said which way it went there is no record to write: the C8 record is
    // keyed by how the path ran, and inventing a `via` would misreport it.
    return record === null ? { kind: "not-tried" } : { kind: "abandoned", record: abandoned(record, reason) };
  }
}

/** A passing record turned into an abandoned one, keeping what the classifier saw. */
function abandoned(record: QuickLog, reason: string): QuickLog {
  return { ...record, outcome: "routed", reason };
}

/**
 * The quick path answered: log it, say it, done. No session is created and nothing is posted.
 *
 * The entry is the C8 answer shape — sessionless, never executed, so it can never count as a
 * dispatch in the recency derivation. `model` and `latency_ms` are the answerer's, the
 * call that produced what was said; the classifier's own are in `quick`. A standing park
 * (reached only by the keyword) or barge-in is untouched: the quick path answered a question,
 * and the request in flight is still waiting for the next utterance.
 */
async function answerDirectly(
  utterance: string,
  context: RoutingContext,
  quick: Extract<QuickAttempt, { kind: "answered" }>,
  deps: RouteDeps,
  now: () => Date,
): Promise<RouteResult> {
  const spoken = spokenAnswer(quick.answer, {
    hu: deps.config.quick_answer_prefix_hu,
    en: deps.config.quick_answer_prefix_en,
  });
  const decision: AnswerDecision = { action: "answer", answer: quick.answer, spoken };
  const entry: DecisionLogEntry = {
    ts: now().toISOString(),
    utterance,
    context_digest: context.digest,
    decision,
    latency_ms: quick.latencyMs,
    model: deps.config.quick_answer_model,
    target_session_id: null,
    executed: false,
    pending_id: null,
    ...(context.interruption === null
      ? {}
      : {
          interruption: {
            ts: context.interruption.ts,
            session_id: context.interruption.session_id,
            answer_id: context.interruption.answer_id,
            interrupted_text: context.interruption.interrupted_text,
          },
        }),
    reachback: false,
    peeked: false,
    fallback: false,
    quick: quick.record,
  };
  appendDecisionEntry(deps.paths.decisionLog, entry);
  await speakThenLiftPause(spoken, "answer", deps);

  return {
    decision,
    executed: false,
    target_session_id: null,
    fallback: false,
    reachback: false,
    peeked: false,
    spoken,
    quick: quick.record,
    latency_ms: quick.latencyMs,
    context_digest: context.digest,
  };
}

/**
 * The ack says when saturation moved something.
 *
 * A person who asked for one session and hears a new one start deserves to know why, and a
 * pause before an answer is a different thing from a stall if you were told it was coming.
 * Appended rather than substituted, exactly like the repair sentences: the model's own ack
 * still says where the request went, and this says what happened to make room for it.
 */
function withSaturationNote(ack: string, plan: SaturationPlan | null): string {
  return plan?.ackSuffix == null ? ack : `${ack} ${plan.ackSuffix}`;
}

/** The same sentence-appending, for the permission guard's divert; a park replaces the ack instead. */
function withPermissionNote(ack: string, permission: PermissionPlan | null): string {
  return permission?.ackSuffix == null ? ack : `${ack} ${permission.ackSuffix}`;
}

/**
 * What the log should say when the dispatch failed after the ladder had already decided.
 * The branch it chose did not happen, so the record says `clarified` — the person got a
 * question — while keeping the measurement and the alternative that is still on offer.
 */
function clarifiedInstead(plan: SaturationPlan): SaturationPlan["saturation"] {
  return plan.saturation === null ? null : { ...plan.saturation, outcome: "clarified" };
}

async function gatherContext(
  deps: RouteDeps,
  now: Date,
): Promise<{
  context: RoutingContext;
  sessions: PoolSession[];
  decisions: DecisionLogEntry[];
  /** The spoken entries the context was built from; the quick gate reads them raw. */
  spoken: SpokenLogEntry[];
}> {
  let sessions: PoolSession[];
  try {
    sessions = await deps.client.listSessions();
  } catch (error) {
    throw new RouteError(
      `Cannot reach the session pool at ${deps.config.omnigent_url}: ${describe(error)}. ` +
        `Run \`bob doctor\` — routing needs the platform up.`,
    );
  }

  const spoken = readSpokenEntries(deps.config.home_dir, {
    sinceDays: deps.config.candidate_window_days,
    now,
  });
  const decisions = readDecisionEntries(deps.paths.decisionLog, { limit: DECISION_HISTORY_LIMIT });
  const dispatches = dispatchEvents(decisions);

  // The unfiltered list is kept: a ledger reach-back needs to address sessions the
  // candidate window has deliberately hidden.
  return {
    sessions,
    decisions,
    spoken,
    context: buildContext({
      sessions,
      spoken,
      dispatches,
      decisions,
      projectsRoot: deps.projectsRoot,
      sessionModels: deps.config.session_models,
      sessionModel: deps.config.session_model,
      projectDirs: deps.projectDirs,
      homeDir: deps.config.home_dir,
      followupWindowMin: deps.config.followup_window_min,
      candidateWindowDays: deps.config.candidate_window_days,
      // The barge-in, if any: freshness is context's to judge, not ours.
      interruption: readLatestInterruption(deps.config.home_dir),
      // How full each candidate is, so the model sees it and the ladder can act on it.
      fillOf: fillReader(deps),
      now,
    }),
  };
}

interface Attempt {
  decision: RouterDecision;
  /** Cumulative across every round the decision took. */
  latencyMs: number;
  /** The context that produced the decision — augmented if a round added to it. */
  context: RoutingContext;
  peeked: boolean;
  /** The ledger query, when a reach-back round happened. */
  lookupQuery?: string;
  /** Set when the deterministic fallback replaced the model's answer. */
  fallbackReason?: string;
}

/**
 * Ask, and be willing to be asked back — at most twice.
 *
 * The model may request a transcript peek (by naming candidates) or a ledger reach-back
 * (by answering `lookup_ledger`). Each is granted once per invocation: enough to resolve
 * a genuine ambiguity, not enough to loop. A second request of the same kind is not an
 * error to argue with, it is a signal the router is not going to settle — so it becomes
 * the deterministic fallback, and the person gets a question instead of a wrong guess.
 */
async function decide(
  utterance: string,
  baseContext: RoutingContext,
  sessions: PoolSession[],
  deps: RouteDeps,
  now: Date,
): Promise<Attempt> {
  let context = baseContext;
  let peeked = false;
  let lookupQuery: string | undefined;
  let latencyMs = 0;

  const fallbackWith = (reason: string): Attempt => ({
    decision: fallbackDecision(deps.config),
    latencyMs,
    context,
    peeked,
    ...(lookupQuery === undefined ? {} : { lookupQuery }),
    fallbackReason: reason,
  });

  for (let round = 0; round < MAX_MODEL_ROUNDS; round += 1) {
    let response;
    try {
      response = await deps.modelCall({
        system: SYSTEM_PROMPT,
        user: buildUserPrompt(context, utterance, now, deps.imageChangeCount !== undefined),
        model: deps.config.router_model,
        timeoutMs: MODEL_TIMEOUT_MS,
      });
    } catch (error) {
      return fallbackWith(`model call failed: ${describe(error)}`);
    }
    latencyMs += response.latencyMs;

    const raw = extractJson(response.raw);
    if (raw === null) return fallbackWith("model returned no JSON object");

    const parsed = parseRouterDecision(raw);
    if (!parsed.ok) return fallbackWith(`decision failed the schema (${parsed.reason})`);
    const decision = normalizeDecision(parsed.decision);

    if (decision.action === "lookup_ledger") {
      if (lookupQuery !== undefined) {
        return fallbackWith("a second ledger lookup in one invocation");
      }
      lookupQuery = decision.query;
      context = withLedgerMatches(context, decision.query, sessions, deps, now);
      continue;
    }

    const candidates = candidatesOf(decision);
    if (!peeked && candidates.length >= PEEK_CANDIDATE_LIMIT) {
      peeked = true;
      const shortlist = candidates.map((candidate) => candidate.session_id);
      context = { ...context, peeks: await fetchPeekExtracts(deps.client, shortlist) };
      continue;
    }

    const executable = checkExecutable(decision, {
      candidateIds: addressableIds(context),
      placement: { projectsRoot: deps.projectsRoot, homeDir: deps.config.home_dir },
      allowedModels: new Set(deps.config.session_models),
      correctableIds: correctableExchangeIds(context),
    });
    if (!executable.ok) return fallbackWith(`decision is not executable: ${executable.reason}`);

    return {
      decision,
      latencyMs,
      context,
      peeked,
      ...(lookupQuery === undefined ? {} : { lookupQuery }),
    };
  }

  return fallbackWith("the router kept asking for more context instead of deciding");
}

function withLedgerMatches(
  context: RoutingContext,
  query: string,
  sessions: PoolSession[],
  deps: RouteDeps,
  now: Date,
): RoutingContext {
  const matches = buildLedgerMatches({
    hits: grepSpokenLedger(deps.config.home_dir, query),
    sessions,
    alreadyOffered: addressableIds(context),
    // A reach-back target is as continuable as any other, so it is measured the same way.
    fillOf: fillReader(deps),
    now,
  });
  // A miss must change the prompt, or the re-ask is byte-identical to the round that asked
  // for the lookup and the model's only move left is the second lookup the contract refuses.
  if (matches.length === 0) return { ...context, ledger_miss: query };
  return { ...context, ledger_matches: [...context.ledger_matches, ...matches] };
}

/**
 * A reach-back is a `continue` to a session the candidate window had hidden. Tagging it is
 * what makes the pattern visible later: a run of reach-backs to the same transcript says
 * value is stranded there that should have been produced into files (D9).
 *
 * The ledger is the only door to a hidden session, so a ledger match IS the reach-back
 * test: buildContext drops out-of-window sessions from the candidates, and the
 * executability gate refuses any target that is neither a candidate nor a ledger match.
 */
/**
 * The fill reader this run uses: whatever was injected, else the real one. The projects
 * directory is Claude Code's own, which is where a transcript fallback would find its file.
 */
/**
 * Whether a compaction asked of this session would actually do anything.
 *
 * Only liveness is asked, and only of the one session about to be compacted. A session
 * whose runner is offline has no pane holding the context, and the relaunch that a control
 * event triggers brings the pane up empty — history replays on the first *message*, not at
 * launch. Unknown liveness is treated as alive: the guard acts on a fact, not on the
 * absence of one, and a needless compaction costs a pause where a needless question costs
 * the answer.
 */
async function canCompact(sessionId: string, deps: RouteDeps): Promise<boolean> {
  try {
    return (await deps.client.sessionState(sessionId)).runner_online !== false;
  } catch {
    // The dispatch that follows will surface a real outage; this check must not invent one.
    return true;
  }
}

/**
 * The target's launch args, read the same way `canCompact` reads liveness — and failing
 * the same way: a snapshot that cannot be read yields "unknown", never a verdict. The
 * guard acts only on a measurement; the dispatch that follows surfaces any real outage.
 */
async function launchArgsOf(sessionId: string, deps: RouteDeps): Promise<LaunchArgsReading> {
  try {
    return { known: true, args: (await deps.client.sessionState(sessionId)).terminal_launch_args };
  } catch {
    return { known: false };
  }
}

function fillReader(deps: RouteDeps): (session: PoolSession) => Fill | null {
  if (deps.fillOf !== undefined) return deps.fillOf;
  const projectsDir = join(homedir(), ".claude", "projects");
  return (session) => readFill(session, { projectsDir });
}

function describeReachback(
  decision: RouterDecision,
  targetSessionId: string | null,
  attempt: Attempt,
): { reachback: boolean; reason?: string } {
  if (decision.action !== "continue" || targetSessionId === null) return { reachback: false };

  const fromLedger = attempt.context.ledger_matches.find((match) => match.id === targetSessionId);
  if (fromLedger === undefined) return { reachback: false };

  const modelReason = decision.candidates?.find(
    (candidate) => candidate.session_id === targetSessionId,
  )?.reason;
  const reason =
    modelReason ??
    (attempt.lookupQuery === undefined
      ? undefined
      : `surfaced by ledger lookup "${attempt.lookupQuery}"`);
  return { reachback: true, ...(reason === undefined ? {} : { reason }) };
}

function fallbackDecision(config: BobConfig): RouterDecision {
  return { action: "clarify", question: config.clarify_fallback_text };
}

/**
 * The target's status the moment we dispatched — read off the context the decision was made
 * from, because it cannot be reconstructed later. This is what decides, at correction time,
 * whether the turn then running belongs to this dispatch (see repair.ts).
 */
/**
 * Whether the decision that was executed is still the one the model gave.
 *
 * Compared by value, not by reference: the guard and the ladder both rebuild the decision
 * with a spread when they act, and both return the original object untouched when they do
 * not — so reference equality would happen to work today and break the first time either
 * one rebuilds a decision it did not change. Key order is normalised because a spread does
 * not preserve it.
 */
function sameDecision(left: RouterDecision, right: RouterDecision): boolean {
  return canonical(left) === canonical(right);
}

function canonical(decision: RouterDecision): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(decision).sort(([a], [b]) => a.localeCompare(b))),
  );
}

function targetStatusAtDispatch(decision: RouterDecision, context: RoutingContext): string {
  if (decision.action === "new") return "new";
  if (decision.action !== "continue") return "unknown";
  const candidate =
    context.candidates.find((session) => session.id === decision.session_id) ??
    context.ledger_matches.find((session) => session.id === decision.session_id);
  return candidate?.status ?? "unknown";
}

/**
 * The note goes to the session that was actually cut off, and only when this dispatch is
 * going back to it. Routed elsewhere, the barge-in is none of that session's business —
 * and a new session has no interrupted answer to be told about.
 */
function noteForInterrupted(decision: RouterDecision, context: RoutingContext): string | null {
  const cut = context.interruption;
  if (cut === null || decision.action !== "continue") return null;
  if (cut.session_id !== decision.session_id) return null;
  return interruptionNote(cut.interrupted_text);
}

/** The exchanges a correction may name: the ones that actually dispatched somewhere. */
function correctableExchangeIds(context: RoutingContext): Set<string> {
  return new Set(
    context.recent_exchanges
      .filter((exchange) => exchange.target_session_id !== null)
      .map((exchange) => exchange.id),
  );
}

/**
 * An exchange id back to the decision-log entry it stands for. The id is per-invocation;
 * the ts underneath it is the durable identity, so the lookup goes id → ts → entry.
 */
function resolveExchange(
  context: RoutingContext,
  decisions: DecisionLogEntry[],
  exchangeId: string,
): DecisionLogEntry | null {
  const exchange = context.recent_exchanges.find((candidate) => candidate.id === exchangeId);
  if (exchange === undefined) return null;
  return decisions.find((entry) => entry.ts === exchange.ts) ?? null;
}

/**
 * The router writes its ack before the repair has run, so it cannot know whether the undo
 * worked — which is why the recipe forbids it from claiming one. The outcome is appended
 * here, where it is known. An ack that says "undone" over a message still sitting in a
 * queue is worse than the misroute it is reporting on.
 */
function spokenWithRepair(ack: string, repair: RepairResult | null, config: BobConfig): string {
  if (repair === null) return ack;
  if (WITHDRAWN.includes(repair.outcome)) return `${ack} ${config.correction_undone_text}`;
  if (repair.outcome === "left-asleep") return `${ack} ${config.correction_asleep_text}`;
  if (UNWITHDRAWN.includes(repair.outcome)) return `${ack} ${config.correction_blocked_text}`;
  // nothing-to-undo: there was no previous dispatch. Saying so would be noise.
  return ack;
}

function spokenTextOf(decision: RouterDecision): string {
  switch (decision.action) {
    case "continue":
    case "new":
      return decision.ack;
    case "clarify":
      return decision.question;
    case "undo":
      return decision.ack;
    case "lookup_ledger":
      // Unreachable: a lookup is either granted (and re-asked) or turned into the fallback.
      return decision.query;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
