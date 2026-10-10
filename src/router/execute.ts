/**
 * Executability and execution.
 *
 * A decision passing the C5 schema only proves it is well formed. It can still name a
 * session that does not exist or a directory that was never created — a schema cannot
 * check the world. So every decision is checked against the pool and the filesystem
 * *before* any side effect, and a failure routes to the deterministic fallback rather
 * than to a guess.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { correctionTarget, type RouterDecision } from "../contracts/decision.ts";
import type { OmnigentClient } from "../omnigent/client.ts";
import type { PendingQuestion } from "../omnigent/parse.ts";
import { routedMessage } from "./convention.ts";

export type ExecutabilityResult = { ok: true } | { ok: false; reason: string };

/** Expand `~` and make the placement path absolute before anything is checked against it. */
export function normalizeDecision(decision: RouterDecision): RouterDecision {
  if (decision.action !== "new") return decision;
  return { ...decision, cwd: expandPath(decision.cwd) };
}

export function expandPath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return resolve(path);
}

export interface PlacementBounds {
  /** Directory whose immediate children are the offered project workspaces. */
  projectsRoot: string;
  /** The designed fallback placement. */
  homeDir: string;
}

export function checkExecutable(
  decision: RouterDecision,
  context: {
    candidateIds: Set<string>;
    placement: PlacementBounds;
    /** The closed model vocabulary the prompt offered; membership is checked, never assumed. */
    allowedModels: Set<string>;
    /** Exchange ids the prompt offered as correctable — the ones that actually dispatched. */
    correctableIds: Set<string>;
  },
): ExecutabilityResult {
  // A correction names an exchange, and that name is an address like any other: it must be
  // one the prompt offered. An invented or stale id here would silently undo the wrong thing.
  const corrects = correctionTarget(decision);
  if (corrects !== null && !context.correctableIds.has(corrects)) {
    return {
      ok: false,
      reason: `corrected exchange "${corrects}" is not one of the offered exchanges`,
    };
  }

  switch (decision.action) {
    case "continue":
      return context.candidateIds.has(decision.session_id)
        ? { ok: true }
        : {
            ok: false,
            reason: `session "${decision.session_id}" is not in the candidate pool`,
          };
    case "new": {
      if (!isAbsolute(decision.cwd)) {
        return { ok: false, reason: `cwd "${decision.cwd}" is not an absolute path` };
      }
      if (!isDirectory(decision.cwd)) {
        return { ok: false, reason: `cwd "${decision.cwd}" is not an existing directory` };
      }
      if (!isOfferedPlacement(decision.cwd, context.placement)) {
        return {
          ok: false,
          reason:
            `cwd "${decision.cwd}" is outside the offered placements ` +
            `(${context.placement.projectsRoot}/<name> or ${context.placement.homeDir})`,
        };
      }
      if (decision.model !== undefined && !context.allowedModels.has(decision.model)) {
        return {
          ok: false,
          reason:
            `model "${decision.model}" is not one of the offered models ` +
            `(${[...context.allowedModels].join(", ")})`,
        };
      }
      return { ok: true };
    }
    case "clarify":
    // The repair's own address was checked above; the fence does the rest.
    case "undo":
      return { ok: true };
    case "lookup_ledger":
      // The reach-back mechanism arrives in M4; until then an honest fallback beats a
      // silently ignored request for context the model said it needed.
      return { ok: false, reason: "ledger lookup is not available yet" };
  }
}

/**
 * Placement is bounded to exactly what the prompt offered: a direct child of the projects
 * root, or the home directory. "Any directory that exists" is a much larger set, and these
 * sessions are born with bypassPermissions — the permission model leans on being pointed at
 * an owned workspace. The prompt already says so; this is what holds it to it.
 *
 * Exported because it is the one definition of the bound: the saturation ladder and the
 * permission guard both refuse to divert a request anywhere this check would refuse to
 * create a session. `cwd` is resolved here so a workspace read off the pool (which nothing
 * normalized) is measured against the same yardstick as a decision's already-expanded path.
 */
export function isOfferedPlacement(cwd: string, bounds: PlacementBounds): boolean {
  const resolved = resolve(cwd);
  if (resolved === resolve(bounds.homeDir)) return true;
  return (
    dirname(resolved) === resolve(bounds.projectsRoot) && resolved !== resolve(bounds.projectsRoot)
  );
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export interface ExecuteDeps {
  client: Pick<OmnigentClient, "postMessage" | "createSession" | "sessionState" | "answerQuestion">;
  /** The C6 text, injected into every session this router spawns. */
  conventionText: string;
  permissionMode: string;
  /** C3 `session_model` — stated on the launch so a session never inherits the machine's default. */
  sessionModel: string;
  /** C3 `session_effort`, for the same reason. */
  sessionEffort: string;
  /**
   * C3 `owner_name` — who the metadata block says may not be watching a terminal. It travels
   * on every dispatch because the block does, and it comes from config so a fresh install
   * never tells its sessions somebody else's name.
   */
  ownerName: string;
  /**
   * The C6 interruption note, when this dispatch goes back to a session whose answer was
   * cut off. Only a `continue` can carry one — a session created by this decision has no
   * interrupted answer of its own.
   */
  interruptionNote?: string | null;
  /** Visual take marker; never shown to the routing model. */
  imageChangeCount?: number;
  assertImageAvailable?: () => void;
}

export interface ExecutionOutcome {
  /** The session the utterance actually reached; null when nothing was dispatched. */
  targetSessionId: string | null;
  executed: boolean;
  /** The server's handle on this message, when it gave one. A correction reads it back. */
  pendingId: string | null;
  /**
   * How the request reached the session: as a message, or as the answer to a question it was
   * parked on. Null when nothing was dispatched.
   */
  delivery: "message" | "answer" | null;
}

export async function executeDecision(
  decision: RouterDecision,
  deps: ExecuteDeps,
): Promise<ExecutionOutcome> {
  switch (decision.action) {
    case "continue": {
      // Reviving a stopped session is free: the message itself relaunches it. The voice
      // marker rides along — without it the session cannot tell a spoken request from a
      // typed one, and answers the wrong medium (observed on first real use: a voice
      // question answered in markdown, in silence).
      deps.assertImageAvailable?.();
      const text = routedMessage(
        decision.session_id,
        decision.request,
        deps.ownerName,
        deps.interruptionNote ?? null,
        deps.imageChangeCount,
      );
      // A session parked on a question takes no message: Omnigent holds it in pending_inputs
      // until the dialog is cleared by hand (measured 2026-10-10 — one spoken answer waited
      // 32 minutes). The person heard the question spoken, so what they say next is the answer.
      const question = await pendingQuestionOf(decision.session_id, deps);
      if (question !== null) {
        await deps.client.answerQuestion(
          decision.session_id,
          question.elicitation_id,
          answersFor(question, text),
        );
        return {
          targetSessionId: decision.session_id,
          executed: true,
          pendingId: null,
          delivery: "answer",
        };
      }
      const posted = await deps.client.postMessage(decision.session_id, text);
      return {
        targetSessionId: decision.session_id,
        executed: true,
        pendingId: posted.pendingId,
        delivery: "message",
      };
    }

    case "new": {
      const { id } = await deps.client.createSession({
        workspace: decision.cwd,
        permissionMode: deps.permissionMode,
        // What the utterance asked for, else what was decided in config. Never the machine's.
        model: decision.model ?? deps.sessionModel,
        effort: decision.effort ?? deps.sessionEffort,
        appendSystemPrompt: deps.conventionText,
      });
      deps.assertImageAvailable?.();
      const posted = await deps.client.postMessage(
        id,
        routedMessage(id, decision.request, deps.ownerName, null, deps.imageChangeCount),
      );
      return { targetSessionId: id, executed: true, pendingId: posted.pendingId, delivery: "message" };
    }

    case "clarify":
    case "lookup_ledger":
    // An undo has already done its work in the repair step; there is nothing to dispatch.
    case "undo":
      return { targetSessionId: null, executed: false, pendingId: null, delivery: null };
  }
}

/**
 * An unreadable snapshot is not a reason to drop the request: posting is what happened before
 * questions were answered, and the worst it does is wait behind the dialog.
 */
async function pendingQuestionOf(
  sessionId: string,
  deps: ExecuteDeps,
): Promise<PendingQuestion | null> {
  try {
    return (await deps.client.sessionState(sessionId)).pending_question ?? null;
  } catch {
    return null;
  }
}

/**
 * One spoken reply answers the whole dialog. It goes to the first question once, whole; the
 * others point back to it rather than repeat the metadata block per question.
 */
function answersFor(question: PendingQuestion, text: string): Record<string, string> {
  const [first, ...rest] = question.questions;
  const answers: Record<string, string> = { [first!]: text };
  for (const other of rest) {
    answers[other] = `Answered together with "${first}" — see that answer.`;
  }
  return answers;
}
