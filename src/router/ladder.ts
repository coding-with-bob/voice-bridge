/**
 * What a fill reading does to a decision, decided before anything is dispatched.
 *
 * The router has already chosen WHERE the request goes; nothing here overturns that. This
 * only asks whether the chosen session has room for it, and if not, which of two ways out
 * costs less. The ladder:
 *
 * - under `SOFT_FILL` — nothing happens. Most sessions live here.
 * - `SOFT_FILL` … `HARD_FILL` — an *invocation* is born in a fresh session in the same
 *   workspace; a *follow-up* is delivered untouched. The asymmetry is the whole point: an
 *   invocation carries its own subject and loses nothing by moving, while a follow-up
 *   means nothing outside the conversation that holds its subject.
 * - at or above `HARD_FILL` — an invocation still moves; a follow-up is delivered, but the
 *   session compacts first, so the request arrives to a context that can hold it.
 *
 * When the classification is uncertain the caller has already resolved it to `follow-up`
 * (see `RequestKindSchema`), so an unclassified request is compacted rather than moved.
 * That is the recoverable error: a pause, instead of a fresh session answering a question
 * whose subject it has never seen.
 *
 * One place the design met the world and bent. A diverted request needs somewhere to be
 * born, and placement is bounded to the offered vocabulary — a project directory or home —
 * because these sessions run with `bypassPermissions`. A saturated session whose workspace
 * is outside that vocabulary therefore cannot be diverted at all. Rather than clarify (which
 * would answer nothing) or invent a placement (which the executability check would refuse
 * anyway), such a request falls to the follow-up branch: compacted at the hard threshold,
 * untouched below it. The request still lands, in the only place it can.
 */
import { dirname, resolve } from "node:path";
import type { RouterDecision } from "../contracts/decision.ts";
import type { Saturation, SaturationAlternative } from "../contracts/decision.ts";
import type { PlacementBounds } from "./execute.ts";
import type { RoutingContext } from "./context.ts";
import { bandFor, type Fill } from "./saturation.ts";

/** The sentences appended to the ack when saturation changed what happened. */
export interface SaturationTexts {
  /** The request was moved to a new session because the old one was full. */
  diverted: string;
  /** The session was compacted first, and the request went there anyway. */
  compacted: string;
}

export interface SaturationPlan {
  /** The decision as it should now be executed — rewritten only when the ladder acted. */
  decision: RouterDecision;
  /** The session to compact before dispatching, or null. */
  compact: string | null;
  /** The measurement and the branch not taken, for the log; null when nothing was measured. */
  saturation: Saturation | null;
  /** Appended to the spoken ack, so the person hears that saturation moved something. */
  ackSuffix: string | null;
}

/** Nothing measured, nothing changed. */
function untouched(decision: RouterDecision): SaturationPlan {
  return { decision, compact: null, saturation: null, ackSuffix: null };
}

export function planForSaturation(input: {
  decision: RouterDecision;
  context: RoutingContext;
  placement: PlacementBounds;
  texts: SaturationTexts;
}): SaturationPlan {
  const { decision, context, placement, texts } = input;
  // Only a continue can land on a session that is already full. A new session is empty by
  // construction, and the other actions dispatch nothing at all.
  if (decision.action !== "continue") return untouched(decision);

  const target = findCandidate(context, decision.session_id);
  const fill = target?.fill ?? null;
  const band = bandFor(fill?.ratio ?? null);
  if (fill === null || band === "clear") return untouched(decision);

  // Absent means follow-up: see the module comment on which way the error is cheap.
  const kind = decision.request_kind ?? "follow-up";
  const workspace = target?.workspace ?? null;
  const divertTo =
    kind === "invocation" && workspace !== null && isOfferedPlacement(workspace, placement)
      ? workspace
      : null;

  const measured = { session_id: decision.session_id, fill, band };

  if (divertTo !== null) {
    return {
      decision: {
        action: "new",
        cwd: divertTo,
        request: withHandoff(decision.request, decision.session_id),
        ack: decision.ack,
        ...(decision.corrects === undefined ? {} : { corrects: decision.corrects }),
      },
      compact: null,
      saturation: record(measured, "diverted-to-new", {
        action: "continue",
        session_id: decision.session_id,
        spoken: "continue in the session that was already full",
      }),
      ackSuffix: texts.diverted,
    };
  }

  // The follow-up branch, and the branch an undivertable invocation falls to. Below the
  // hard threshold there is still room, so the request goes as it is.
  if (band === "soft") {
    return {
      decision,
      compact: null,
      saturation: record(measured, "unchanged", alternativePlacement(workspace, placement)),
      ackSuffix: null,
    };
  }

  return {
    decision,
    compact: decision.session_id,
    saturation: record(measured, "compacted-then-continued", alternativePlacement(workspace, placement)),
    ackSuffix: texts.compacted,
  };
}

/**
 * The line a diverted request carries into its new session.
 *
 * Deliberately thin. It names the run this one follows and points at where durable state
 * would be, and says nothing about the work itself — the router does not interpret the
 * domain, and a summary it invented here would be exactly that.
 */
export function withHandoff(request: string, previousSessionId: string): string {
  return (
    `${request}\n\n` +
    `(previous run: session ${previousSessionId}; ` +
    `durable state is in the project, e.g. JOURNAL.md)`
  );
}

/**
 * The branch not taken when the request stayed put. A fresh session in the same workspace
 * when that is a placement we could actually have used; otherwise the honest answer is that
 * there was nowhere to divert to, and the alternative names the home directory instead —
 * the one placement always available.
 */
function alternativePlacement(
  workspace: string | null,
  placement: PlacementBounds,
): SaturationAlternative {
  const cwd =
    workspace !== null && isOfferedPlacement(workspace, placement) ? workspace : placement.homeDir;
  return { action: "new", cwd, spoken: "start a fresh session instead" };
}

function record(
  measured: { session_id: string; fill: Fill; band: "soft" | "hard" },
  outcome: Saturation["outcome"],
  rejected: SaturationAlternative,
): Saturation {
  return {
    session_id: measured.session_id,
    tokens: measured.fill.tokens,
    window: measured.fill.window,
    ratio: measured.fill.ratio,
    source: measured.fill.source,
    band: measured.band,
    outcome,
    rejected,
  };
}

function findCandidate(
  context: RoutingContext,
  sessionId: string,
): { workspace: string | null; fill: Fill | null } | null {
  return (
    context.candidates.find((candidate) => candidate.id === sessionId) ??
    context.ledger_matches.find((match) => match.id === sessionId) ??
    null
  );
}

/** The same bound the executability check enforces; a divert that it would refuse is no divert. */
function isOfferedPlacement(cwd: string, bounds: PlacementBounds): boolean {
  const resolved = resolve(cwd);
  if (resolved === resolve(bounds.homeDir)) return true;
  return (
    dirname(resolved) === resolve(bounds.projectsRoot) && resolved !== resolve(bounds.projectsRoot)
  );
}
