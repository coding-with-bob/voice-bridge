/**
 * What a routed `continue` does when its target would stop to ask for permission.
 *
 * Every session this bridge creates is born with `--permission-mode bypassPermissions`
 * (D10): a spoken request runs unattended or it does not run at all. But the router can
 * `continue` into a session the bridge did not create — one born in the web UI, whose
 * launch args carry no mode. Cold-resumed, such a session comes up in default mode and
 * parks on its first permission prompt, silently, while the person who spoke the request
 * hears an ack and assumes it is running. Measured 2026-08-31 on the daily inbox routine:
 * the first voice `continue` into a UI-born session, the first silent park.
 *
 * The mode cannot be switched programmatically on a live session — Omnigent's own cycle
 * walker excludes `bypassPermissions` ("only joins it when launched into"), and the flag
 * is launch-only — so the guard does not try. It reroutes instead, on the same asymmetry
 * the saturation ladder stands on:
 *
 * - an *invocation* carries its own subject and loses nothing by moving — it is diverted
 *   to a fresh session in the same workspace, which is bypass-born by construction;
 * - a *follow-up* means nothing outside the conversation that holds its subject — it is
 *   parked: the warning is spoken, nothing is dispatched, and what happens next is the
 *   person's call (a fresh session by voice, or the prompt answered at the computer).
 *
 * A divert is also a permission widening — the fresh session runs unattended where the
 * old one would have asked — so it is bounded to the placements the router may offer at
 * all: a direct child of the projects root, or home. Outside that bound the guard parks
 * rather than widens, whatever kind the request was.
 */
import type { RouterDecision } from "../contracts/decision.ts";
import type { PermissionGuard } from "../contracts/decision.ts";
import type { RoutingContext } from "./context.ts";
import { isOfferedPlacement, type PlacementBounds } from "./execute.ts";
import { findCandidate, withHandoff } from "./ladder.ts";

/**
 * The launch args as the guard saw them, with "could not look" kept apart from "looked and
 * found none". `null` args are a real measurement — the web-UI-born session stores exactly
 * that — while a failed snapshot is not, and the guard acts only on measurements.
 */
export type LaunchArgsReading = { known: true; args: string[] | null } | { known: false };

/** The sentences appended or spoken when the guard changed what happened. */
export interface PermissionTexts {
  /** The request was moved to a fresh session because the target would have asked. */
  diverted: string;
  /** The request was not sent at all; this warning is the whole spoken answer. */
  parked: string;
}

export interface PermissionPlan {
  /** The decision as it should now be executed — rewritten only when the guard acted. */
  decision: RouterDecision;
  /** What the guard did and to which session, for the log; null when it did nothing. */
  record: PermissionGuard | null;
  /** Appended to the spoken ack on a divert; a park replaces the ack entirely. */
  ackSuffix: string | null;
}

/**
 * Whether an argv grants the unattended run a spoken request needs. Both spellings of the
 * pair form are the bridge's own or a hand-typed launch; the dangerously flag is the same
 * grant under its CLI alias. Anything else — another mode, or no mode at all — means the
 * session will stop to ask.
 */
export function hasBypassPermissions(args: readonly string[]): boolean {
  if (args.includes("--dangerously-skip-permissions")) return true;
  if (args.includes("--permission-mode=bypassPermissions")) return true;
  const flag = args.indexOf("--permission-mode");
  return flag !== -1 && args[flag + 1] === "bypassPermissions";
}

/** Nothing measured, or nothing wrong: the decision passes through untouched. */
function untouched(decision: RouterDecision): PermissionPlan {
  return { decision, record: null, ackSuffix: null };
}

export function planForPermission(input: {
  decision: RouterDecision;
  reading: LaunchArgsReading;
  context: RoutingContext;
  placement: PlacementBounds;
  texts: PermissionTexts;
}): PermissionPlan {
  const { decision, reading, context, placement, texts } = input;
  // Only a continue can land on a session born outside the bridge. A new session is
  // bypass-born by construction, and the other actions dispatch nothing at all.
  if (decision.action !== "continue") return untouched(decision);
  if (!reading.known) return untouched(decision);
  if (hasBypassPermissions(reading.args ?? [])) return untouched(decision);

  // Absent means follow-up — same reading as the ladder's, for the same reason: guessing
  // "follow-up" wrongly costs a question, guessing "invocation" wrongly starts the work
  // in a session that has never seen its subject.
  const kind = decision.request_kind ?? "follow-up";
  const workspace = findCandidate(context, decision.session_id)?.workspace ?? null;
  const divertTo =
    kind === "invocation" && workspace !== null && isOfferedPlacement(workspace, placement)
      ? workspace
      : null;

  if (divertTo !== null) {
    return {
      decision: {
        action: "new",
        cwd: divertTo,
        request: withHandoff(decision.request, decision.session_id),
        ack: decision.ack,
        ...(decision.corrects === undefined ? {} : { corrects: decision.corrects }),
      },
      record: { session_id: decision.session_id, outcome: "diverted-to-new" },
      ackSuffix: texts.diverted,
    };
  }

  // The park: a follow-up, or an invocation with nowhere offered to move it. The warning
  // is the whole answer — sending the request anyway would be the exact silent stall this
  // guard exists to prevent, and widening the placement bound is not the guard's to do.
  return {
    decision: { action: "clarify", question: texts.parked },
    record: { session_id: decision.session_id, outcome: "parked" },
    ackSuffix: null,
  };
}
