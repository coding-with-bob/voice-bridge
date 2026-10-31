/**
 * The quick-answer gate: whether an utterance may skip the router and be answered directly.
 *
 * Precision-first. A missed orphan question costs a session start (~15 s); a false one costs
 * a wrong answer given out of context and a lost session thread. So the gate opens only on a
 * clear pass of one of two frozen branches (C8), and everything else — a closed gate, every
 * classifier error — is the normal router path. There is deliberately no uncertain band: the
 * non-pass side is already the safe side.
 *
 * Jev is shown the router's own context, not a second derivation of it. The thresholds were
 * measured on the replay script's state, though, and the two are not built identically; each
 * place they differ is named in `jevState` below, because a drift in the scores after wiring
 * starts there.
 */
import type { CandidateSession, RoutingContext } from "../context.ts";
import type { Exchange } from "../exchanges.ts";
import {
  JEV_MODEL,
  QUICK_BRANCH_A_VETOES,
  QUICK_BRANCH_B_VETOES,
  QUICK_THRESHOLDS,
  type QuickGateVerdict,
  type QuickLog,
  type QuickScores,
} from "../../contracts/quick-answer.ts";
import type { JevCandidate, JevExchange, JevProject, JevResult, JevState } from "./jev.ts";
import { quickKeyword } from "./keyword.ts";

export type CodeGateSkip = "parked" | "pending-visual" | "visual-capture" | "interruption";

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
 * arriving with this very utterance, a fresh barge-in. None of those is an orphan question
 * whatever its words, and each is something the router already knows how to resolve. They
 * outrank the keyword: the phrase says how the person wants a question answered, not that
 * the request in flight has stopped waiting.
 *
 * `visualCapture` is an input rather than read off the context because the context cannot
 * hold it: a new capture supersedes the older pending visual, and the router clears
 * `pending_visual` for exactly that case — so a capture is visible only to the caller.
 * The parked request and the barge-in are already filtered for freshness by the context
 * build; anything it offers is live.
 */
export function codeGate(input: {
  context: RoutingContext;
  utterance: string;
  visualCapture: boolean;
}): CodeGateResult {
  const { context } = input;
  if (context.parked !== null) return { path: "skip", reason: "parked" };
  if (input.visualCapture) return { path: "skip", reason: "visual-capture" };
  if ((context.pending_visual ?? null) !== null) return { path: "skip", reason: "pending-visual" };
  if (context.interruption !== null) return { path: "skip", reason: "interruption" };

  const keyword = quickKeyword(input.utterance);
  return keyword.forced ? { path: "keyword", utterance: keyword.utterance } : { path: "jev" };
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
 * The state Jev judges the utterance against, built from the routing context.
 *
 * Field names and truncations are the replay's (`stateFor()` in the private eval script);
 * the data is the context's. Where the two differ, the context wins — it is what the router
 * itself sees — and the difference is recorded here:
 *
 * - **Candidates** are the context's pool sessions active inside the candidate window, ordered
 *   by pool activity, and `minutes_ago` is minutes since that activity. The replay took the
 *   sessions the decision log had dispatched to in the last 14 days, ordered and aged by the
 *   last dispatch — so sessions opened by hand appear here and did not there, and archived
 *   ones appeared there and do not here.
 * - **A candidate's requests** come from the recent exchanges that targeted it (the last six
 *   decisions, raw utterances). The replay took the cleaned `request` of every dispatch to the
 *   session inside the 14 days. Expect fewer, rawer lines here — often none.
 * - **Projects** are `project_dirs`, whose requests subtract spoken corrections, cover only
 *   the router's 200-entry log tail and resolve `continue` workspaces from unarchived
 *   sessions. The replay read the full log, kept corrected routes, and saw archived sessions.
 * - **Exchanges** are identical: the same builder, the same limit, clarify filtered after it.
 */
export function jevState(context: RoutingContext, utterance: string, now: Date): JevState {
  // A clarify shown as history makes a repeated question read as a continuation of itself
  // (measured 0.59 → 0.07 on the repeated question once hidden). This is the one piece of
  // context logic the router's own prompt does not have.
  const exchanges = context.recent_exchanges.filter((exchange) => exchange.action !== "clarify");
  return {
    utterance,
    now: now.toISOString(),
    candidates: context.candidates
      .slice(0, MAX_CANDIDATES)
      .map((candidate) => jevCandidate(candidate, exchanges)),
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

function jevCandidate(candidate: CandidateSession, exchanges: Exchange[]): JevCandidate {
  return {
    id: candidate.id.slice(0, ID_PREFIX),
    title: candidate.title,
    workspace: candidate.workspace,
    minutes_ago: candidate.minutes_since_active,
    recent_requests: exchanges
      .filter((exchange) => exchange.target_session_id === candidate.id)
      .slice(-CANDIDATE_REQUESTS)
      .map((exchange) => head(exchange.utterance, REQUEST_CHARS)),
    spoken_tail: candidate.spoken_tail.slice(-CANDIDATE_REQUESTS).map((line) => head(line, SPOKEN_CHARS)),
  };
}

export type JevGateResult =
  | { ok: true; verdict: QuickGateVerdict; scores: QuickScores; latency_ms: number }
  | { ok: false; reason: string; latency_ms: number };

/**
 * Ask Jev and apply the gate. Never throws: `ask` already returns its failures, and a client
 * that throws regardless still only produces a reason — nothing here may stand between an
 * utterance and the router.
 */
export async function jevGate(input: {
  context: RoutingContext;
  utterance: string;
  now: Date;
  ask: (state: JevState) => Promise<JevResult>;
}): Promise<JevGateResult> {
  let result: JevResult;
  try {
    result = await input.ask(jevState(input.context, input.utterance, input.now));
  } catch (error) {
    return { ok: false, reason: `jev threw: ${error instanceof Error ? error.message : String(error)}`, latency_ms: 0 };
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
