/**
 * Did the compaction we asked for actually finish?
 *
 * Asking for a compaction and delivering the request is one fast, safe step: measured live
 * on 2026-08-30, the control event returns in under half a second and the request that
 * follows waits in Claude Code's own composer queue until compaction ends. What that
 * measurement cannot promise is that the compaction *succeeded*. If it failed, the queued
 * request runs against the same full context and dies exactly the way the session this
 * guard was built for died.
 *
 * So the answer is watched for, and it is watched for **outside** `bob route`.
 *
 * The router decides, dispatches, acknowledges and exits — that shape is the reason it has
 * no daemon and cannot wedge. Blocking it for the two minutes a near-full compaction takes
 * would trade that away for a fact the person does not need in order to keep talking. This
 * module is therefore spawned as a detached child of the router process: plain Bun, no
 * model call, no tools. It reads the session's own counters back and decides arithmetically
 * whether the number went down.
 *
 * It looks twice — once at `FIRST_LOOK_MS`, once at `SECOND_LOOK_MS` — because a compaction
 * of a near-full session runs past the first: measured at 49% complete one minute in, and
 * finishing at roughly two. One look would have called that a failure while it was working.
 *
 * On success it says nothing: a person who asked for a thing and got it does not need to be
 * told twice. On failure it speaks one sentence, and that sentence offers the branch the
 * router rejected — so "igen" routes through the same correction machinery as any other
 * change of mind, rather than starting a fresh negotiation.
 *
 * Either way it writes what happened to the decision log. A silent success and a silent bug
 * must not look the same from the outside.
 */
import { appendDecisionEntry } from "./decision-log.ts";
import type { DecisionLogEntry, Saturation } from "../contracts/decision.ts";
import { OmnigentClient } from "../omnigent/client.ts";
import { fillFromPool } from "./saturation.ts";

/** Past the first look a near-full compaction is often still running; measured at 49% at 60s. */
export const FIRST_LOOK_MS = 90_000;
/** Past this one it is not running any more, it is stuck. Measured completion: ~2 minutes. */
export const SECOND_LOOK_MS = 180_000;

export interface CompactWatchInput {
  sessionId: string;
  /** The reading taken before the compaction was asked for — what "went down" is measured against. */
  before: Saturation;
  omnigentUrl: string;
  decisionLogPath: string;
  /** The sentence to speak on failure, with `{session}` still in it. */
  failedText: string;
  /** The decision-log ts of the dispatch this watch belongs to, so the two can be joined. */
  ofTs: string;
}

export type CompactWatchOutcome = "compacted" | "not-compacted" | "unreadable";

/**
 * One look at the session's counters. `compacted` means the number came down — which is the
 * only evidence that matters and the only one that cannot be faked by a status field.
 */
export async function look(
  client: Pick<OmnigentClient, "listSessions">,
  input: { sessionId: string; beforeTokens: number },
): Promise<{ outcome: CompactWatchOutcome; tokens: number | null }> {
  let sessions;
  try {
    sessions = await client.listSessions();
  } catch {
    return { outcome: "unreadable", tokens: null };
  }
  const session = sessions.find((candidate) => candidate.id === input.sessionId);
  if (session === undefined) return { outcome: "unreadable", tokens: null };
  const fill = fillFromPool(session);
  if (fill === null) return { outcome: "unreadable", tokens: null };
  return {
    outcome: fill.tokens < input.beforeTokens ? "compacted" : "not-compacted",
    tokens: fill.tokens,
  };
}

/**
 * The watch itself. Returns the outcome so a test can drive it without a process, and
 * writes the log entry so the real run leaves the same record either way.
 */
export async function watchCompaction(
  input: CompactWatchInput,
  deps: {
    client: Pick<OmnigentClient, "listSessions">;
    speak: (text: string) => Promise<void>;
    wait: (ms: number) => Promise<void>;
    now: () => Date;
    warn?: (message: string) => void;
  },
): Promise<CompactWatchOutcome> {
  let result = await afterWaiting(FIRST_LOOK_MS);
  if (result.outcome !== "compacted") {
    result = await afterWaiting(SECOND_LOOK_MS - FIRST_LOOK_MS);
  }

  if (result.outcome !== "compacted") {
    try {
      await deps.speak(input.failedText.replace("{session}", input.sessionId));
    } catch (error) {
      (deps.warn ?? console.error)(
        `bob compact-watch: could not speak the failure: ${describe(error)}`,
      );
    }
  }

  record(result);
  return result.outcome;

  async function afterWaiting(ms: number) {
    await deps.wait(ms);
    return look(deps.client, { sessionId: input.sessionId, beforeTokens: input.before.tokens });
  }

  function record(final: { outcome: CompactWatchOutcome; tokens: number | null }): void {
    // Written as an ordinary log line with `executed: false`: nothing was dispatched here,
    // and the recency derivation must not mistake a watch for an interaction.
    const entry: DecisionLogEntry = {
      ts: deps.now().toISOString(),
      utterance: `(compaction watch for ${input.sessionId}, dispatched ${input.ofTs})`,
      context_digest:
        `before ${input.before.tokens}/${input.before.window}` +
        `; after ${final.tokens ?? "unreadable"}; ${final.outcome}`,
      decision: null,
      latency_ms: 0,
      model: "(none — the watch asks no model)",
      target_session_id: null,
      executed: false,
      saturation: {
        ...input.before,
        outcome: final.outcome === "compacted" ? "compacted-then-continued" : "clarified",
      },
      reachback: false,
      peeked: false,
      fallback: false,
    };
    try {
      appendDecisionEntry(input.decisionLogPath, entry);
    } catch (error) {
      (deps.warn ?? console.error)(
        `bob compact-watch: could not record the outcome: ${describe(error)}`,
      );
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The entry point the detached child runs. Its whole input arrives as one JSON argument, so
 * the child shares no state with the router that spawned it — the router may already be
 * gone by the time the first look happens, and usually is.
 */
export async function runCompactWatch(
  rawInput: string,
  speaker: (text: string) => Promise<void>,
): Promise<CompactWatchOutcome> {
  const input = JSON.parse(rawInput) as CompactWatchInput;
  return watchCompaction(input, {
    client: new OmnigentClient({ baseUrl: input.omnigentUrl }),
    speak: speaker,
    wait: (ms) => new Promise((settle) => setTimeout(settle, ms)),
    now: () => new Date(),
  });
}
