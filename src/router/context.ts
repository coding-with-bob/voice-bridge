/**
 * Assembling what the router model gets to see.
 *
 * Three tiers, none of which we maintain by hand: pool metadata the server already keeps
 * (title, workspace, status, recency), the tail of the spoken ledger (a byproduct of
 * speaking, exactly router-prompt-sized), and — derived at read time, never stored — the
 * most recent interaction, which is the latest of "who last spoke" and "who was last
 * dispatched to". A pointer file would have been a cache that drifts; two event logs cannot.
 *
 * This module is pure: everything it needs arrives as arguments, so the routing rules are
 * testable against fixtures without a server, a model, or a clock.
 */
import type { PoolSession, SessionStatus } from "../omnigent/parse.ts";
import type { Fill } from "./saturation.ts";
import type { SpokenLogEntry } from "../contracts/spoken-log.ts";
import type { LedgerHit } from "./ledger.ts";
import type { DecisionLogEntry } from "../contracts/decision.ts";
import type { InterruptionRecord } from "../contracts/playback.ts";
import { buildExchanges, type Exchange } from "./exchanges.ts";
import type { DispatchEvent } from "./decision-log.ts";
import { isOfferedPlacement } from "./execute.ts";
import { pendingVisualRequest, type PendingVisualRequest } from "../visual/pending.ts";
import type { ProjectDir } from "./projects.ts";

/** How many spoken lines per session the model sees. Enough to recognise, short enough to scan. */
const SPOKEN_TAIL_LINES = 2;

/** A reach-back offers a shortlist, not the whole ledger. */
const MAX_LEDGER_MATCHES = 5;

export interface CandidateSession {
  id: string;
  title: string | null;
  workspace: string | null;
  status: SessionStatus;
  minutes_since_active: number;
  spoken_tail: string[];
  /**
   * How full this session's context already is, or null when nothing measured it. Carried
   * on the candidate rather than looked up later because the decision and the dispatch must
   * agree about the same reading — a second measurement between them could disagree.
   */
  fill: Fill | null;
}

/**
 * A session surfaced by a ledger reach-back. It is addressable but sits outside the
 * candidate window — the horizon-free path the window would otherwise cut off.
 */
export interface LedgerMatch extends CandidateSession {
  /** The spoken lines that matched the query, so the model can see why it surfaced. */
  matched_lines: string[];
}

/** A tier-3 transcript extract: the end of a candidate's conversation, not its opening. */
export interface PeekExtract {
  session_id: string;
  turns: Array<{ role: string; text: string }>;
}

/**
 * A request the permission guard held back, still waiting for the person to say what to do
 * with it.
 *
 * The guard's park is a spoken question — "ask for a new session, or take it at the
 * computer" — and until 2026-08-31 that was the whole of it: the next utterance arrived at
 * a router that knew the session, the workspace and the cleaned request, and had thrown all
 * three away. The answer ("start it in a new session") then carried no subject of its own,
 * so it routed as a fresh request and found nothing. This is those three facts, kept.
 *
 * Derived like everything else here, from the decision log at read time. Nothing is stored,
 * so nothing can drift, and a park cannot outlive the log line that recorded it.
 */
export interface ParkedRequest {
  /** The park's own decision-log timestamp — what a resolution names. */
  ts: string;
  minutes_ago: number;
  /** The request as the target would have received it, or the raw utterance for older logs. */
  request: string;
  /** The session it was headed for, and where it would still be answered at the computer. */
  session_id: string;
  /** That session's workspace, as the pool reports it — shown whether usable or not. */
  workspace: string | null;
  /**
   * Where a fresh session for this request may be born: the workspace when it is inside the
   * offered placements, null when it is not. Not a rare null — the park that motivated all
   * this sat in the OS home, which is neither a project directory nor bob's own home, and
   * that is exactly why the guard could not divert it in the first place.
   */
  placement: string | null;
  /** What was said out loud when it parked: the question this is waiting on. */
  question: string;
}

export interface RecentInteraction {
  session_id: string;
  kind: "spoken" | "dispatch";
  minutes_ago: number;
  within_followup_window: boolean;
}

export interface RoutingContext {
  candidates: CandidateSession[];
  /** Added by a ledger reach-back round; empty until one happens. */
  ledger_matches: LedgerMatch[];
  /**
   * The query of a reach-back that surfaced nothing new; null until that happens. Without
   * this the re-ask after a miss is byte-identical to the first round, and the model's only
   * remaining move is the second lookup the contract refuses (the 2026-08-27 fallback).
   */
  ledger_miss: string | null;
  /** Added by a tier-3 peek round; empty until one happens. */
  peeks: PeekExtract[];
  /** The dialogue so far, derived from the two event logs — never stored anywhere. */
  recent_exchanges: Exchange[];
  most_recent: RecentInteraction | null;
  /**
   * The request the permission guard is still holding, if any. Unlike the barge-in below it
   * survives intervening dispatches: a bias is consumed by the next utterance, but an open
   * question is not answered by someone changing the subject.
   */
  parked: ParkedRequest | null;
  /** A visual request still waiting on a routing clarification; no image bytes. */
  pending_visual?: PendingVisualRequest | null;
  /**
   * The barge-in the *previous* utterance performed, when it is still fresh enough to
   * bias this one (C7). Null in the ordinary case — most utterances interrupt nothing.
   */
  interruption: InterruptionRecord | null;
  /** Absolute root the project names hang off. Without it the model has to guess a prefix. */
  projects_root: string;
  /**
   * The placement vocabulary — directory names under the root, so the model cannot invent a
   * path — with how long each has been quiet. Quiet is derived from two signs of life, the
   * filesystem's and the decision log's own routes, because a human deciding where work goes
   * sees the dust on a folder; null means neither source could be read, which is unknown,
   * not ancient.
   */
  project_dirs: ProjectEntry[];
  home_dir: string;
  /** The model vocabulary, offered the same way placement is: a list, and nothing outside it. */
  session_models: string[];
  /** What a new session runs on when the utterance asks for nothing. */
  session_model: string;
  followup_window_min: number;
  candidate_window_days: number;
  /** One line describing what the model saw; goes into the decision log for later forensics. */
  digest: string;
}

export interface ContextInput {
  sessions: PoolSession[];
  spoken: SpokenLogEntry[];
  dispatches: DispatchEvent[];
  /** Full decision entries, for the exchanges view; the dispatches above drive recency. */
  decisions?: DecisionLogEntry[];
  projectsRoot: string;
  projectDirs: ProjectDir[];
  homeDir: string;
  sessionModels: string[];
  sessionModel: string;
  followupWindowMin: number;
  candidateWindowDays: number;
  /** The latest C7 record on disk, if any; freshness is judged here, not by the caller. */
  interruption?: InterruptionRecord | null;
  /**
   * How full a given session is. Injected rather than read here so this module stays pure —
   * and so a regression row can declare a candidate's fill outright instead of staging a
   * transcript on disk to imply one. Absent means every fill is unknown, which routes as it
   * always did.
   */
  fillOf?: (session: PoolSession) => Fill | null;
  now: Date;
}

export function buildContext(input: ContextInput): RoutingContext {
  const nowSeconds = input.now.getTime() / 1000;
  const windowSeconds = input.candidateWindowDays * 86_400;
  const tails = spokenTails(input.spoken);

  const candidates = input.sessions
    .filter((session) => !session.archived && session.status !== "failed")
    .map((session) => ({ session, activeAt: session.updated_at ?? session.created_at }))
    .filter(({ activeAt }) => nowSeconds - activeAt <= windowSeconds)
    .sort((left, right) => right.activeAt - left.activeAt)
    .map(({ session, activeAt }) => ({
      id: session.id,
      title: session.title,
      workspace: session.workspace,
      status: session.status,
      minutes_since_active: Math.max(0, Math.floor((nowSeconds - activeAt) / 60)),
      spoken_tail: tails.get(session.id) ?? [],
      fill: input.fillOf?.(session) ?? null,
    }));

  const addressable = new Set(candidates.map((c) => c.id));
  const mostRecent = deriveMostRecent(input, addressable);
  const interruption = freshInterruption(input, addressable);
  const parked = standingPark(input, candidates);
  const pendingVisual = pendingVisualRequest(input.decisions ?? [], input.now, input.followupWindowMin);

  return {
    candidates,
    ledger_matches: [],
    ledger_miss: null,
    peeks: [],
    recent_exchanges: buildExchanges({
      decisions: input.decisions ?? [],
      spoken: input.spoken,
      now: input.now,
    }),
    most_recent: mostRecent,
    parked,
    pending_visual: pendingVisual,
    interruption,
    projects_root: input.projectsRoot,
    project_dirs: projectEntries(input),
    home_dir: input.homeDir,
    session_models: input.sessionModels,
    session_model: input.sessionModel,
    followup_window_min: input.followupWindowMin,
    candidate_window_days: input.candidateWindowDays,
    digest: describeDigest(candidates, mostRecent, interruption, parked),
  };
}

/**
 * The park still waiting for an answer, or null.
 *
 * Three ways one stops being offered, each for its own reason. It goes stale — the
 * follow-up window, the same horizon every other "is this still the same conversation"
 * judgment uses. It was answered — a later decision named its timestamp in `resolves_park`,
 * which is the model's own statement that the utterance it routed was the reply. Or its
 * target has left the pool, in which case there is no longer a session being kept away from
 * the request, and the whole warning has nothing to be about.
 *
 * What is deliberately *not* here: consumption by the next dispatch. The barge-in works
 * that way because it is a bias, and a bias that outlived one utterance would haunt the
 * next. A park is an open question, and someone answering a different question in between
 * does not close it.
 */
export interface ProjectEntry {
  name: string;
  /** Whole days since the last sign of life; null when nothing could be read. */
  quiet_days: number | null;
  /** What the project says it is (see ProjectDir); the *mi ez* half of the evidence. */
  description: string | null;
  /**
   * The newest requests that actually went there — executed routes only, corrected ones
   * subtracted, identical repeats collapsed, capped at two. The *mi jar ide* half: the
   * vocabulary of a project's recurring work, which no directory name or README carries.
   */
  recent_requests: string[];
}

/**
 * Dust on the project names. The filesystem gives one reading; the decision log gives the
 * other — a request routed there and executed is a sign of life the filesystem may not show,
 * because the session works in the directory without necessarily touching its top level.
 * A decision that was never executed proves nothing: the router *wanting* to send work
 * somewhere is not the same as work having happened there.
 *
 * Known bias, accepted with eyes open: an executed route counts as life even when it was a
 * misroute, so the router's own mistakes refresh the very signal meant to expose them. The
 * first route into a dead folder still meets the full dust — replayed on the real log, the
 * 2026-08-29 inbox misroute would have seen "quiet for ~5 years" — and it is the repeats
 * that self-launder. The counterweight is durable correction evidence, deliberately left to
 * a later round; dropping the route signal instead would blind the reading for projects a
 * session uses without writing (the clipboard-analysis kind).
 */
const RECENT_REQUESTS_MAX = 2;

function projectEntries(input: ContextInput): ProjectEntry[] {
  // A spoken correction withdraws the evidence: the person said that route was wrong, so
  // it must count neither as life nor as vocabulary. of_ts is the durable pointer.
  const corrected = new Set(
    (input.decisions ?? [])
      .map((entry) => entry.correction?.of_ts)
      .filter((ts): ts is string => ts !== undefined),
  );
  const workspaceOf = new Map(
    input.sessions
      .filter((session) => session.workspace !== null)
      .map((session) => [session.id, session.workspace as string]),
  );

  const routed = new Map<string, number>();
  const requests = new Map<string, string[]>();
  const entries = [...(input.decisions ?? [])].sort(
    (left, right) => Date.parse(right.ts) - Date.parse(left.ts),
  );
  for (const entry of entries) {
    if (entry.executed !== true || corrected.has(entry.ts)) continue;
    const decision = entry.decision;
    const cwd =
      decision?.action === "new"
        ? decision.cwd
        : decision?.action === "continue"
          ? (workspaceOf.get(decision.session_id) ?? null)
          : null;
    if (cwd === null || decision === null) continue;
    const at = Date.parse(entry.ts);
    if (!Number.isFinite(at)) continue;
    const prior = routed.get(cwd);
    if (prior === undefined || at > prior) routed.set(cwd, at);
    if (decision.action !== "new" && decision.action !== "continue") continue;
    const seen = requests.get(cwd) ?? [];
    if (seen.length < RECENT_REQUESTS_MAX && !seen.includes(decision.request)) {
      requests.set(cwd, [...seen, decision.request]);
    }
  }

  return input.projectDirs.map(({ name, last_activity_ms, description }) => {
    const path = `${input.projectsRoot}/${name}`;
    const viaRoute = routed.get(path) ?? null;
    const freshest = Math.max(last_activity_ms ?? -Infinity, viaRoute ?? -Infinity);
    return {
      name,
      quiet_days:
        freshest === -Infinity
          ? null
          : Math.max(0, Math.floor((input.now.getTime() - freshest) / 86_400_000)),
      description,
      recent_requests: requests.get(path) ?? [],
    };
  });
}

function standingPark(input: ContextInput, candidates: CandidateSession[]): ParkedRequest | null {
  const decisions = input.decisions ?? [];
  const resolved = new Set(
    decisions.map((entry) => entry.resolves_park).filter((ts): ts is string => ts !== undefined),
  );

  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const entry = decisions[index]!;
    if (entry.permission_guard?.outcome !== "parked") continue;
    if (resolved.has(entry.ts)) continue;

    const at = Date.parse(entry.ts);
    if (!Number.isFinite(at)) continue;
    const minutesAgo = (input.now.getTime() - at) / 60_000;
    if (minutesAgo < 0 || minutesAgo > input.followupWindowMin) return null;

    const sessionId = entry.permission_guard.session_id;
    const target = candidates.find((candidate) => candidate.id === sessionId);
    if (target === undefined) return null;

    // The cleaned request when the log has it, the raw utterance when it does not. Older
    // lines predate `decision_as_routed`, and the utterance is the same request with the
    // dictation noise still in — worse to route on, far better than nothing.
    const routed = entry.decision_as_routed;
    const request =
      routed !== undefined && (routed.action === "continue" || routed.action === "new")
        ? routed.request
        : entry.utterance;
    const workspace = target.workspace;

    return {
      ts: entry.ts,
      minutes_ago: Math.max(0, Math.floor(minutesAgo)),
      request,
      session_id: sessionId,
      workspace,
      placement:
        workspace !== null &&
        isOfferedPlacement(workspace, {
          projectsRoot: input.projectsRoot,
          homeDir: input.homeDir,
        })
          ? workspace
          : null,
      question: entry.decision?.action === "clarify" ? entry.decision.question : "",
    };
  }
  return null;
}

/**
 * A barge-in biases the *next* utterance and only for as long as a follow-up would be one.
 *
 * Three ways it stops being offered, each for its own reason: an hour-old cut must not
 * haunt an unrelated request (the follow-up window); a dispatch after the cut means some
 * utterance has already been routed under this bias and consumed it; and a session that
 * has left the pool cannot be continued, so biasing towards it would only invite a
 * decision that cannot execute. A sessionless cut — an interrupted router ack — was never
 * an event worth routing on in the first place.
 */
function freshInterruption(
  input: ContextInput,
  addressable: Set<string>,
): InterruptionRecord | null {
  const record = input.interruption ?? null;
  if (record === null || record.session_id === null) return null;
  if (!addressable.has(record.session_id)) return null;

  const at = Date.parse(record.ts);
  if (!Number.isFinite(at)) return null;
  const minutesAgo = (input.now.getTime() - at) / 60_000;
  if (minutesAgo < 0 || minutesAgo > input.followupWindowMin) return null;

  const latestDispatch = input.dispatches
    .map((dispatch) => Date.parse(dispatch.ts))
    .filter((ts) => Number.isFinite(ts))
    .sort((left, right) => right - left)[0];
  if (latestDispatch !== undefined && latestDispatch >= at) return null;

  return record;
}

function spokenTails(entries: SpokenLogEntry[]): Map<string, string[]> {
  const tails = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.session_id === null) continue; // router acks belong to no session
    const lines = tails.get(entry.session_id) ?? [];
    lines.push(entry.text);
    tails.set(entry.session_id, lines.slice(-SPOKEN_TAIL_LINES));
  }
  return tails;
}

/**
 * The latest of the two event streams. A session that has since left the pool is dropped:
 * offering an unaddressable target would only invite a decision that cannot be executed.
 */
function deriveMostRecent(input: ContextInput, addressable: Set<string>): RecentInteraction | null {
  const events: Array<{ session_id: string; at: number; kind: "spoken" | "dispatch" }> = [];
  for (const entry of input.spoken) {
    if (entry.session_id === null) continue;
    events.push({ session_id: entry.session_id, at: Date.parse(entry.ts), kind: "spoken" });
  }
  for (const dispatch of input.dispatches) {
    events.push({ session_id: dispatch.session_id, at: Date.parse(dispatch.ts), kind: "dispatch" });
  }

  const latest = events
    .filter((event) => Number.isFinite(event.at) && addressable.has(event.session_id))
    .sort((left, right) => right.at - left.at)[0];
  if (latest === undefined) return null;

  const minutesAgo = Math.max(0, Math.floor((input.now.getTime() - latest.at) / 60_000));
  return {
    session_id: latest.session_id,
    kind: latest.kind,
    minutes_ago: minutesAgo,
    within_followup_window: minutesAgo <= input.followupWindowMin,
  };
}

function describeDigest(
  candidates: CandidateSession[],
  mostRecent: RecentInteraction | null,
  interruption: InterruptionRecord | null,
  parked: ParkedRequest | null,
): string {
  const recent =
    mostRecent === null
      ? "no recent interaction"
      : `most recent ${mostRecent.session_id} ${mostRecent.minutes_ago}m ago (${mostRecent.kind}` +
        `${mostRecent.within_followup_window ? ", in window" : ", out of window"})`;
  const cut = interruption === null ? "" : `; barge-in on ${interruption.session_id}`;
  const held = parked === null ? "" : `; park standing on ${parked.session_id}`;
  return `${candidates.length} candidates; ${recent}${cut}${held}`;
}

/** Every session the model may legitimately address: the window plus any reach-back matches. */
export function addressableIds(context: RoutingContext): Set<string> {
  return new Set([
    ...context.candidates.map((candidate) => candidate.id),
    ...context.ledger_matches.map((match) => match.id),
  ]);
}

/**
 * Turn ledger hits into addressable candidates. Sessions the pool no longer knows about are
 * dropped: surfacing an unreachable target would only invite a decision that cannot execute.
 */
export function buildLedgerMatches(input: {
  hits: LedgerHit[];
  sessions: PoolSession[];
  alreadyOffered: Set<string>;
  /** Same reading as the candidate list gets, for the same reason. */
  fillOf?: (session: PoolSession) => Fill | null;
  now: Date;
}): LedgerMatch[] {
  const nowSeconds = input.now.getTime() / 1000;
  const bySession = new Map<string, { lines: string[]; score: number }>();
  for (const hit of input.hits) {
    const id = hit.entry.session_id;
    if (id === null || input.alreadyOffered.has(id)) continue;
    const existing = bySession.get(id) ?? { lines: [], score: 0 };
    existing.lines.push(hit.entry.text);
    existing.score = Math.max(existing.score, hit.score);
    bySession.set(id, { lines: existing.lines.slice(-SPOKEN_TAIL_LINES), score: existing.score });
  }

  const matches: Array<LedgerMatch & { score: number }> = [];
  for (const [id, matched] of bySession) {
    const session = input.sessions.find((candidate) => candidate.id === id);
    if (session === undefined || session.status === "failed") continue;
    const activeAt = session.updated_at ?? session.created_at;
    matches.push({
      id: session.id,
      title: session.title,
      workspace: session.workspace,
      status: session.status,
      minutes_since_active: Math.max(0, Math.floor((nowSeconds - activeAt) / 60)),
      spoken_tail: [],
      fill: input.fillOf?.(session) ?? null,
      matched_lines: matched.lines,
      score: matched.score,
    });
  }

  // Best match first, recency breaking ties, and a hard cap: a reach-back is meant to put a
  // shortlist in front of the model, not to paste the ledger into the prompt.
  return matches
    .sort((left, right) =>
      right.score === left.score
        ? left.minutes_since_active - right.minutes_since_active
        : right.score - left.score,
    )
    .slice(0, MAX_LEDGER_MATCHES)
    .map(({ score: _score, ...match }) => match);
}
