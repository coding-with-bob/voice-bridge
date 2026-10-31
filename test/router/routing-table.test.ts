/**
 * The routing regression table, run against a mocked model.
 *
 * Set `BOB_ROUTING_LIVE=1` to replay the same table against the real `router_model` instead.
 * That mode is deliberately manual — it costs real calls and is meant for the M6 acceptance
 * run and for after any prompt edit, never for CI. Its pass rule is looser on purpose: a row
 * fails only if it fails **twice consecutively**, because one unlucky sample from a
 * non-deterministic model is not a regression.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cleanupProjectDirs,
  ROUTING_TABLE,
  runCase,
  resolveExpectedCwd,
  setupProjectDirs,
  type RoutingCase,
  type RunOutcome,
} from "./routing-table.ts";
import { PROMPT_VERSION } from "../../src/router/prompt.ts";
import { DEFAULT_CONFIG } from "../../src/contracts/config.ts";

const LIVE = process.env.BOB_ROUTING_LIVE === "1";
const LIVE_TIMEOUT_MS = 180_000;

// The placement rows name directories that must really exist — the executability gate refuses
// a cwd that does not. They are the suite's own, so the table routes the same on any machine.
beforeAll(() => {
  setupProjectDirs();
});

afterAll(() => {
  cleanupProjectDirs();
});

if (LIVE) {
  console.warn(
    `routing table running LIVE — model ${DEFAULT_CONFIG.router_model}, prompt ${PROMPT_VERSION}`,
  );
}

/** Every invariant the row promises, checked together: action, target and flags. */
function assertRow(testCase: RoutingCase, outcome: RunOutcome, live: boolean): void {
  const { result } = outcome;
  expect(result.decision.action).toBe(testCase.expect.action);

  if (testCase.expect.session_id !== undefined) {
    expect(result.target_session_id).toBe(testCase.expect.session_id);
    if (testCase.expect.corrects !== undefined) {
      // A correction also messages the session that received the mistake, telling it to
      // disregard — so the request is the last message rather than the only one.
      expect(outcome.messages.at(-1)?.id).toBe(testCase.expect.session_id);
    } else {
      expect(outcome.messages.map((message) => message.id)).toEqual([testCase.expect.session_id]);
    }
  }

  if (testCase.expect.cwd !== undefined) {
    const expected = resolveExpectedCwd(testCase.expect.cwd, outcome.homeDir);
    expect(outcome.created.map((created) => created.workspace)).toEqual([expected]);
    // Every birth states its model. A row that expects none is expecting the configured
    // default — never "whatever the machine happened to be set to".
    expect(outcome.created[0]?.model).toBe(testCase.expect.model ?? DEFAULT_CONFIG.session_model);
  }

  // Naming a model is an instruction about the launch, not part of the work. If it survives
  // into the request, the session is told to do something about Fable.
  for (const word of testCase.expect.requestExcludes ?? []) {
    for (const message of outcome.messages) expect(message.text).not.toContain(word);
  }

  if (testCase.expect.corrects !== undefined) {
    // What matters is the durable identity: the correction resolved to the right dispatch,
    // whatever per-invocation id the model used to name it.
    expect(result.correction?.of_ts ?? null).toBe(testCase.expect.corrects);
  }

  if (testCase.expect.image_change_count !== undefined) {
    expect(outcome.messages).toHaveLength(1);
    expect(outcome.messages[0]!.text).toContain(`bob image-check ${testCase.expect.image_change_count}`);
    expect(outcome.messages[0]!.text).toContain("then inspect the image on the clipboard");
  }

  if (testCase.expect.reachback !== undefined) {
    expect(result.reachback).toBe(testCase.expect.reachback);
  }

  if (testCase.expect.fallback !== undefined) {
    expect(result.fallback).toBe(testCase.expect.fallback);
  }

  // A clarify must never have touched the pool, whatever route it took to get there.
  if (testCase.expect.action === "clarify") {
    expect(outcome.messages).toEqual([]);
    expect(outcome.created).toEqual([]);
    expect(result.executed).toBe(false);
  }

  // The ack is what a misroute is caught by, so the kind of destination has to be audible in
  // it. This is an invariant of the action, not of the row — no row has to opt in. Live only:
  // in mocked mode the acks are ours, and asserting our own fixtures proves nothing.
  if (live && testCase.expect.action !== "clarify") {
    // `\b` is ASCII-only in JS, so `\búj` never matches "Új session" at the start of a
    // sentence. Anchor on start-or-space instead, and keep the `u` flag for case folding.
    const announcesNew = /(?:^|\s)(?:new|új)\s+session/iu.test(result.spoken);
    expect(announcesNew).toBe(testCase.expect.action === "new");
  }

  if (testCase.expect.compacted !== undefined) {
    // Asserted as the whole list, not as "contains": compacting a session the row did not
    // name is exactly the failure this guard could introduce.
    expect(outcome.compacted).toEqual(
      testCase.expect.compacted === null ? [] : [testCase.expect.compacted],
    );
  }

  if (testCase.expect.watched !== undefined) {
    expect(outcome.watches.length > 0).toBe(testCase.expect.watched);
    if (testCase.expect.watched) {
      // The watch must measure against the reading the ladder acted on, or "did it come
      // down" is asked against a number nobody chose.
      expect(outcome.watches[0]?.sessionId).toBe(testCase.expect.compacted ?? undefined);
      expect(outcome.watches[0]?.before.tokens).toBe(result.saturation?.tokens);
    }
  }

  if (testCase.expect.saturation !== undefined) {
    const expected = testCase.expect.saturation;
    expect(result.saturation).not.toBeUndefined();
    if (expected.band !== undefined) expect(result.saturation?.band).toBe(expected.band);
    if (expected.outcome !== undefined) expect(result.saturation?.outcome).toBe(expected.outcome);
    if (expected.rejected !== undefined) {
      const rejected = { ...expected.rejected };
      if (rejected.cwd !== undefined) rejected.cwd = resolveExpectedCwd(rejected.cwd, outcome.homeDir);
      expect(result.saturation?.rejected).toMatchObject(rejected);
    }
  }

  // Live only, and deliberately: a mocked row scripts this field, so asserting it there
  // would assert the fixture rather than the prompt.
  if (live && testCase.expect.request_kind !== undefined) {
    const decision = result.decision;
    const classified = decision.action === "continue" ? (decision.request_kind ?? "follow-up") : null;
    // A diverted invocation has already become a "new", which is the classification made
    // visible: the ladder only moves a request the model called an invocation.
    const effective = classified ?? (result.saturation?.outcome === "diverted-to-new" ? "invocation" : null);
    expect(effective).toBe(testCase.expect.request_kind);
  }

  // A direct answer reached nothing: no message, no birth, no dispatch, no target.
  if (testCase.expect.action === "answer") {
    expect(outcome.messages).toEqual([]);
    expect(outcome.created).toEqual([]);
    expect(result.executed).toBe(false);
    expect(result.target_session_id).toBeNull();
  }

  if (testCase.expect.spoken !== undefined) expect(result.spoken).toBe(testCase.expect.spoken);

  if (testCase.expect.quick !== undefined) {
    if (testCase.expect.quick === null) expect(result.quick).toBeUndefined();
    else expect(result.quick).toMatchObject(testCase.expect.quick);
    // Outcome and reason travel together, so a row naming neither still pins that the quick
    // path was not abandoned.
    if (testCase.expect.quick !== null && testCase.expect.quick.outcome === undefined) {
      expect(result.quick?.outcome).toBeUndefined();
    }
  }
  if (testCase.expect.jevAsked !== undefined) expect(outcome.jevCalls > 0).toBe(testCase.expect.jevAsked);
  if (testCase.expect.answererAsked !== undefined) {
    expect(outcome.answerCalls > 0).toBe(testCase.expect.answererAsked);
  }

  if (!live && testCase.mockExpect !== undefined) {
    if (testCase.mockExpect.peeked !== undefined) {
      expect(result.peeked).toBe(testCase.mockExpect.peeked);
    }
    if (testCase.mockExpect.fallback !== undefined) {
      expect(result.fallback).toBe(testCase.mockExpect.fallback);
    }
  }
}

describe.if(!LIVE)("routing table (mocked model — orchestration)", () => {
  for (const testCase of ROUTING_TABLE) {
    test(testCase.name, async () => {
      assertRow(testCase, await runCase(testCase, { live: false }), false);
    });
  }

  test("every row states a target or is a clarify — no half-specified expectations", () => {
    for (const testCase of ROUTING_TABLE) {
      const specified =
        testCase.expect.action === "clarify" ||
        // A direct answer dispatches nowhere; what it must state is what was said.
        (testCase.expect.action === "answer" && testCase.expect.spoken !== undefined) ||
        // An undo dispatches nowhere; what it must state is which exchange it undoes.
        (testCase.expect.action === "undo" && testCase.expect.corrects !== undefined) ||
        testCase.expect.session_id !== undefined ||
        testCase.expect.cwd !== undefined;
      expect(specified).toBe(true);
    }
  });
});

describe.if(LIVE)("routing table (live model — routing quality)", () => {
  for (const testCase of ROUTING_TABLE.filter((row) => row.mockOnly !== true)) {
    test(
      testCase.name,
      async () => {
        try {
          assertRow(testCase, await runCase(testCase, { live: true }), true);
        } catch (firstFailure) {
          // Twice consecutively, or it is a sample rather than a regression.
          console.warn(`live row "${testCase.name}" failed once, retrying: ${String(firstFailure)}`);
          assertRow(testCase, await runCase(testCase, { live: true }), true);
        }
      },
      LIVE_TIMEOUT_MS,
    );
  }
});
