/**
 * The quick-answer gate: whether an utterance may skip the router and be answered directly.
 *
 * Precision-first. A missed orphan question costs a session start (~15 s); a false one costs
 * a wrong answer given out of context and a lost session thread. So the gate opens only on a
 * clear pass of one of two frozen branches (C8), and everything else — a closed gate, every
 * classifier error — is the normal router path. There is deliberately no uncertain band: the
 * non-pass side is already the safe side.
 *
 * Jev is shown the router's own context and the logs it was built from. The thresholds were
 * measured on the replay script's state, so each candidate's lines are derived the way the
 * replay derived them; what still differs is named in `jevState` below, because a drift in
 * the scores after wiring starts there.
 */
import type { CandidateSession, RoutingContext } from "../context.ts";
import type { DecisionLogEntry } from "../../contracts/decision.ts";
import type { SpokenLogEntry } from "../../contracts/spoken-log.ts";
import {
  JEV_MODEL,
  JEV_TIMEOUT_MS,
  QUICK_BRANCH_A_VETOES,
  QUICK_BRANCH_B_VETOES,
  QUICK_THRESHOLDS,
  type QuickGateVerdict,
  type QuickLog,
  type QuickScores,
} from "../../contracts/quick-answer.ts";
import type { JevCandidate, JevExchange, JevProject, JevResult, JevState } from "./jev.ts";
import { quickKeyword } from "./keyword.ts";

export type CodeGateSkip = "parked" | "pending-visual" | "visual-capture";

export type CodeGateResult =
  | { path: "skip"; reason: CodeGateSkip }
  | { path: "keyword"; utterance: string }
  | { path: "jev" };

/**
 * Stage one, deterministic and free: decide before any call whether the quick path is even
 * a question.
 *
 * Skipped outright when the utterance is about something already in flight — a parked
 * request waiting on its answer, a visual request waiting on a clarification or a capture
 * arriving with this very utterance. None of those is an orphan question whatever its words,
 * and each is something the router already knows how to resolve.
 *
 * A fresh barge-in is deliberately not a skip. A short push-to-talk tap means "stop talking",
 * and what follows is as often a retry or an unrelated question as a reaction to the answer
 * cut off. Jev decides: its `continues_listed` and `depends_on_prior` vetoes catch the
 * reaction, and the interrupted session is on the candidate list it is shown.
 *
 * The spoken keyword outranks the parked request: it is the owner's explicit instruction
 * about this utterance, and a park keeps standing for the next one either way.
 * It does not outrank a visual take, because the answerer is shown words only — a question
 * about an image would be answered without the image. Without the keyword, the order of the
 * skip reasons is unchanged.
 *
 * `visualCapture` is an input rather than read off the context because the context cannot
 * hold it: a new capture supersedes the older pending visual, and the router clears
 * `pending_visual` for exactly that case — so a capture is visible only to the caller.
 * The parked request is already filtered for freshness by the context build; anything it
 * offers is live.
 */
export function codeGate(input: {
  context: RoutingContext;
  utterance: string;
  visualCapture: boolean;
}): CodeGateResult {
  const { context } = input;
  const visual: CodeGateSkip | null = input.visualCapture
    ? "visual-capture"
    : (context.pending_visual ?? null) !== null
      ? "pending-visual"
      : null;

  // With the keyword spoken, only a visual can still stop it, so a visual is the reason given.
  const keyword = quickKeyword(input.utterance);
  if (keyword.forced) {
    return visual === null ? { path: "keyword", utterance: keyword.utterance } : { path: "skip", reason: visual };
  }

  if (context.parked !== null) return { path: "skip", reason: "parked" };
  if (visual !== null) return { path: "skip", reason: visual };
  return { path: "jev" };
}

/** The replay's own caps — part of the state the thresholds were measured on. */
const MAX_CANDIDATES = 10;
const CANDIDATE_REQUESTS = 2;
const REQUEST_CHARS = 70;
const SPOKEN_CHARS = 110;
const ID_PREFIX = 8;

/**
 * The two-branch gate over one score set. Inclusive on both sides, as measured.
 *
 * Branch A, a factual question: answerable, and none of the six vetoes says it belongs to a
 * session, needs a tool, concerns the speaker's own things, is work, or wants a long answer.
 * Branch B, a social act: a greeting or thanks reads as an instruction about the speaker's own
 * world, and is still not session work — so those two vetoes do not apply, and the positive
 * needs a higher score instead. A is checked first only so the verdict names one branch.
 */
export function quickVerdict(scores: QuickScores): QuickGateVerdict {
  const vetoed = (keys: readonly (keyof QuickScores)[]) =>
    keys.some((key) => scores[key] > QUICK_THRESHOLDS.veto);

  if (scores.general_knowledge_answerable >= QUICK_THRESHOLDS.positive && !vetoed(QUICK_BRANCH_A_VETOES)) {
    return { open: true, branch: "answerable" };
  }
  if (scores.is_social_act >= QUICK_THRESHOLDS.social && !vetoed(QUICK_BRANCH_B_VETOES)) {
    return { open: true, branch: "social" };
  }
  return { open: false };
}

/**
 * The two event logs as `bob route` read them for this utterance, oldest first. The context
 * has already summarised both for the router's prompt; Jev's candidates need them raw, because
 * the replay derived each candidate's lines straight from the logs, not from that summary.
 */
export interface JevHistory {
  /** The decision-log tail the router read (its 200-entry history limit). */
  decisions: readonly DecisionLogEntry[];
  /** The spoken entries the router read (the candidate window's daily files). */
  spoken: readonly SpokenLogEntry[];
}

/**
 * The state Jev judges the utterance against, built from the routing context and the logs.
 *
 * Field names and truncations are the replay's (`stateFor()` in the private eval script).
 * Each candidate's lines are derived exactly as the replay derived them; which candidates
 * there are is the context's, because the pool is the live truth. What that leaves different:
 *
 * - **Identical — a candidate's requests**: the `request` of its last two executed dispatches
 *   inside the candidate window, from the decision log (the raw utterance only for an entry
 *   without one), head 70. **Its spoken tail**: that session's last two spoken lines, head 110.
 *   Both stop at the utterance's own moment, as the replay stopped at the row being scored.
 * - **Nearly identical — the sources' reach**: the router reads a 200-entry decision tail and
 *   only the candidate window's spoken files; the replay read both logs whole. A session
 *   whose two latest dispatches are older than 200 entries, or whose last words are older than
 *   the window, shows fewer lines here.
 * - **Different — candidate membership and order**: the context's pool sessions active inside
 *   the window, ordered by pool activity, with `minutes_ago` since that activity. The replay
 *   took the sessions the decision log had dispatched to in the window, ordered and aged by
 *   the last dispatch — so sessions opened by hand appear here and did not there, and archived
 *   ones appeared there and do not here.
 * - **Different — projects**: `project_dirs`, whose requests subtract spoken corrections, cover
 *   only the 200-entry tail and resolve `continue` workspaces from unarchived sessions. The
 *   replay read the full log, kept corrected routes, and saw archived sessions.
 * - **Identical — exchanges**: the same builder, the same limit, clarify filtered after it.
 */
export function jevState(
  context: RoutingContext,
  utterance: string,
  now: Date,
  history: JevHistory,
): JevState {
  // A clarify shown as history makes a repeated question read as a continuation of itself
  // (measured 0.59 → 0.07 on the repeated question once hidden). This is the one piece of
  // context logic the router's own prompt does not have.
  const exchanges = context.recent_exchanges.filter((exchange) => exchange.action !== "clarify");
  const nowMs = now.getTime();
  const windowMs = context.candidate_window_days * 86_400_000;
  const dispatches = history.decisions.filter((entry) => {
    const at = Date.parse(entry.ts);
    return entry.executed && entry.target_session_id !== null && at < nowMs && nowMs - at <= windowMs;
  });
  const spoken = history.spoken.filter(
    (line) => line.session_id !== null && Date.parse(line.ts) < nowMs,
  );
  return {
    utterance,
    now: now.toISOString(),
    candidates: context.candidates
      .slice(0, MAX_CANDIDATES)
      .map((candidate) => jevCandidate(candidate, dispatches, spoken)),
    projects: context.project_dirs.map(
      ({ name, description, recent_requests }): JevProject => ({
        name,
        ...(description === null ? {} : { description }),
        ...(recent_requests.length === 0
          ? {}
          : { recent_requests: recent_requests.map((request) => head(request, REQUEST_CHARS)) }),
      }),
    ),
    exchanges: exchanges.map(
      (exchange): JevExchange => ({
        id: exchange.id,
        minutes_ago: exchange.minutes_ago,
        utterance: exchange.utterance,
        action: exchange.action,
        target: exchange.target_session_id === null ? null : exchange.target_session_id.slice(0, ID_PREFIX),
        reply: exchange.reply,
      }),
    ),
  };
}

function jevCandidate(
  candidate: CandidateSession,
  dispatches: readonly DecisionLogEntry[],
  spoken: readonly SpokenLogEntry[],
): JevCandidate {
  return {
    id: candidate.id.slice(0, ID_PREFIX),
    title: candidate.title,
    workspace: candidate.workspace,
    minutes_ago: candidate.minutes_since_active,
    recent_requests: dispatches
      .filter((entry) => entry.target_session_id === candidate.id)
      .slice(-CANDIDATE_REQUESTS)
      .map((entry) => head(requestOf(entry), REQUEST_CHARS)),
    spoken_tail: spoken
      .filter((line) => line.session_id === candidate.id)
      .slice(-CANDIDATE_REQUESTS)
      .map((line) => head(line.text, SPOKEN_CHARS)),
  };
}

/** The cleaned request a dispatch carried; the replay's `request ?? utterance`. */
function requestOf(entry: DecisionLogEntry): string {
  const decision = entry.decision;
  return decision !== null && (decision.action === "new" || decision.action === "continue")
    ? decision.request
    : entry.utterance;
}

export type JevGateResult =
  | { ok: true; verdict: QuickGateVerdict; scores: QuickScores; latency_ms: number }
  | { ok: false; reason: string; latency_ms: number };

/**
 * Ask Jev and apply the gate. Never throws: `ask` already returns its failures, and a client
 * that throws regardless still only produces a reason — nothing here may stand between an
 * utterance and the router.
 *
 * Never waits past the budget either. The real client aborts its own request at the same
 * 1.5 s, but the router is the one waiting, so the bound is held here, for any `ask`.
 */
export async function jevGate(input: {
  context: RoutingContext;
  utterance: string;
  now: Date;
  history: JevHistory;
  ask: (state: JevState) => Promise<JevResult>;
  /** Overridable so a test can watch the budget hold without waiting 1.5 s. */
  budgetMs?: number;
}): Promise<JevGateResult> {
  const budgetMs = input.budgetMs ?? JEV_TIMEOUT_MS;
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), budgetMs);
  });
  let result: JevResult | "late";
  try {
    result = await Promise.race([
      input.ask(jevState(input.context, input.utterance, input.now, input.history)),
      late,
    ]);
  } catch (error) {
    return { ok: false, reason: `jev threw: ${error instanceof Error ? error.message : String(error)}`, latency_ms: 0 };
  } finally {
    clearTimeout(timer);
  }
  if (result === "late") {
    return {
      ok: false,
      reason: `jev timeout: no answer within ${budgetMs} ms`,
      latency_ms: Math.round(performance.now() - started),
    };
  }
  if (!result.ok) return { ok: false, reason: `jev ${result.kind}: ${result.detail}`, latency_ms: result.latency_ms };
  return { ok: true, verdict: quickVerdict(result.scores), scores: result.scores, latency_ms: result.latency_ms };
}

/**
 * The `quick` log record for a Jev gate result. An open gate is recorded as a pass; if the
 * answerer bails out afterwards, the caller turns it into an abandoned record with its own
 * reason. A closed gate and a failed call are already abandoned: the utterance routes.
 */
export function quickLogFor(result: JevGateResult): QuickLog {
  if (!result.ok) {
    return { via: "jev", model: JEV_MODEL, latency_ms: result.latency_ms, outcome: "routed", reason: result.reason };
  }
  const passed: QuickLog = { via: "jev", scores: result.scores, model: JEV_MODEL, latency_ms: result.latency_ms };
  return result.verdict.open ? passed : { ...passed, outcome: "routed", reason: "gate closed" };
}

/** The replay's truncation: whitespace collapsed, then cut with an ellipsis. */
function head(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}
