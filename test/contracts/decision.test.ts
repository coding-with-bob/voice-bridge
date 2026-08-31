import { describe, expect, test } from "bun:test";
import {
  candidatesOf,
  RouterDecisionSchema,
  DecisionLogEntrySchema,
  parseRouterDecision,
} from "../../src/contracts/decision.ts";

describe("C5 router decision — discriminated union", () => {
  test("accepts a complete continue decision", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "continue",
      session_id: "sess-1",
      request: "add the missing test",
      ack: "Passing it to the subtitle session.",
    });
    expect(parsed.action).toBe("continue");
    if (parsed.action === "continue") expect(parsed.session_id).toBe("sess-1");
  });

  test("accepts a complete new decision", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "new",
      cwd: "/Users/sam/dev/pipeline",
      request: "summarise the readme",
      ack: "Starting a fresh session in pipeline.",
    });
    expect(parsed.action).toBe("new");
  });

  /**
   * A spoken request may name the model the new session is born on. It is optional because
   * the config default is the answer almost every time, and it lives only on `new`: Omnigent
   * persists `terminal_launch_args` onto the session, so a revived session comes back on the
   * model it was born with. There is no such thing as continuing a session differently.
   */
  test("a new decision may name the model and effort it is born with", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "new",
      cwd: "/Users/sam/dev/notes",
      request: "summarise the PDF",
      ack: "Új session Fable-lel: notes.",
      model: "claude-fable-5",
      effort: "medium",
    });
    expect(parsed.action).toBe("new");
    if (parsed.action === "new") {
      expect(parsed.model).toBe("claude-fable-5");
      expect(parsed.effort).toBe("medium");
    }
  });

  test("an effort Claude Code does not have is not a decision", () => {
    const result = parseRouterDecision({
      action: "new",
      cwd: "/tmp",
      request: "r",
      ack: "a",
      effort: "enthusiastic",
    });
    expect(result.ok).toBe(false);
  });

  /**
   * Identification is semantic: the correction names the exchange it undoes, and even an
   * undo — nowhere to re-route to — must say which one. An unidentifiable correction is a
   * clarify at the prompt level, and a schema failure here.
   */
  test("a correction names the exchange it corrects", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "continue",
      session_id: "sess-invoices",
      request: "did the export include November?",
      ack: "Beküldve az invoice sessionnek.",
      corrects: "x2",
    });
    if (parsed.action === "continue") expect(parsed.corrects).toBe("x2");
  });

  test("an undo without a named exchange is not a decision", () => {
    expect(parseRouterDecision({ action: "undo", ack: "ok" }).ok).toBe(false);
    expect(parseRouterDecision({ action: "undo", corrects: "x1", ack: "ok" }).ok).toBe(true);
  });

  test("accepts clarify and lookup_ledger", () => {
    expect(
      RouterDecisionSchema.parse({ action: "clarify", question: "Which project?" }).action,
    ).toBe("clarify");
    expect(
      RouterDecisionSchema.parse({ action: "lookup_ledger", query: "subtitle" }).action,
    ).toBe("lookup_ledger");
  });

  test("any variant may carry candidates", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "clarify",
      question: "Which one?",
      candidates: [
        { session_id: "a", reason: "mentions subtitles" },
        { session_id: "b", reason: "same workspace" },
      ],
    });
    expect(candidatesOf(parsed)).toHaveLength(2);
  });

  // The contract's core promise: structurally valid but unexecutable must be impossible.
  test("rejects continue without a session_id", () => {
    expect(() =>
      RouterDecisionSchema.parse({ action: "continue", request: "r", ack: "a" }),
    ).toThrow();
  });

  test("rejects continue with an empty session_id", () => {
    expect(() =>
      RouterDecisionSchema.parse({ action: "continue", session_id: "", request: "r", ack: "a" }),
    ).toThrow();
  });

  test("rejects new without a cwd", () => {
    expect(() => RouterDecisionSchema.parse({ action: "new", request: "r", ack: "a" })).toThrow();
  });

  test("rejects continue carrying a cwd instead of a session_id", () => {
    expect(() =>
      RouterDecisionSchema.parse({ action: "continue", cwd: "/tmp", request: "r", ack: "a" }),
    ).toThrow();
  });

  test("rejects an unknown action", () => {
    expect(() => RouterDecisionSchema.parse({ action: "delete", session_id: "x" })).toThrow();
  });

  test("rejects clarify without a question", () => {
    expect(() => RouterDecisionSchema.parse({ action: "clarify" })).toThrow();
  });

  test("tolerates extra keys the model volunteers (they are stripped)", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "clarify",
      question: "Which project?",
      confidence: 0.4,
    });
    expect(parsed).toEqual({ action: "clarify", question: "Which project?" });
  });
});

describe("answering a parked request", () => {
  test("a continue or a new may declare that it resolves the standing park", () => {
    for (const decision of [
      { action: "continue", session_id: "s1", request: "r", ack: "a", resolves_park: true },
      { action: "new", cwd: "/Users/sam/dev/gmail", request: "r", ack: "a", resolves_park: true },
    ]) {
      expect(RouterDecisionSchema.parse(decision)).toMatchObject({ resolves_park: true });
    }
  });

  test("the flag is optional — almost no decision answers a park", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "new",
      cwd: "/Users/sam/dev/gmail",
      request: "r",
      ack: "a",
    });
    expect("resolves_park" in parsed && parsed.resolves_park).toBeFalsy();
  });
});

describe("parseRouterDecision", () => {
  test("returns ok for a valid decision", () => {
    const result = parseRouterDecision({ action: "clarify", question: "Which?" });
    expect(result.ok).toBe(true);
  });

  test("returns a reason instead of throwing for an invalid decision", () => {
    const result = parseRouterDecision({ action: "continue", request: "r", ack: "a" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("session_id");
  });
});

describe("C5 decision log entry", () => {
  const entry = {
    ts: "2026-08-15T10:00:00.000Z",
    utterance: "add the missing test",
    context_digest: "3 sessions; last spoken sess-1 4m ago",
    decision: { action: "continue", session_id: "sess-1", request: "r", ack: "a" },
    latency_ms: 1840,
    model: "claude-opus-5",
    target_session_id: "sess-1",
    executed: true,
    reachback: false,
    peeked: false,
    fallback: false,
  };

  test("accepts a complete entry", () => {
    expect(DecisionLogEntrySchema.parse(entry).executed).toBe(true);
  });

  test("accepts a null target when nothing was dispatched", () => {
    const clarified = {
      ...entry,
      decision: { action: "clarify", question: "Which project?" },
      target_session_id: null,
      executed: false,
    };
    expect(DecisionLogEntrySchema.parse(clarified).target_session_id).toBeNull();
  });

  test("requires the fields that drive recency and reporting", () => {
    for (const key of [
      "ts",
      "target_session_id",
      "executed",
      "reachback",
      "peeked",
      "fallback",
    ] as const) {
      const { [key]: _dropped, ...rest } = entry;
      expect(() => DecisionLogEntrySchema.parse(rest)).toThrow();
    }
  });

  test("records what the model routed when a guard rewrote it before the dispatch", () => {
    const rewritten = {
      ...entry,
      decision: { action: "clarify", question: "That one waits for approvals." },
      decision_as_routed: {
        action: "continue",
        session_id: "sess-1",
        request: "run the inbox triage",
        ack: "Sent to the inbox session.",
        request_kind: "invocation",
      },
      permission_guard: { session_id: "sess-1", outcome: "parked" },
      target_session_id: null,
      executed: false,
    };
    expect(DecisionLogEntrySchema.parse(rewritten).decision_as_routed).toMatchObject({
      action: "continue",
      request_kind: "invocation",
    });
  });

  test("names the park it resolved by that park's own timestamp", () => {
    const resolving = { ...entry, resolves_park: "2026-08-15T09:58:00.000Z" };
    expect(DecisionLogEntrySchema.parse(resolving).resolves_park).toBe(
      "2026-08-15T09:58:00.000Z",
    );
  });

  test("a continue may classify itself as a fresh invocation or a follow-up", () => {
    for (const kind of ["invocation", "follow-up"] as const) {
      const parsed = RouterDecisionSchema.parse({
        action: "continue",
        session_id: "sess-1",
        request: "run the fetch episodes workflow again",
        ack: "Beküldve.",
        request_kind: kind,
      });
      expect(parsed).toMatchObject({ request_kind: kind });
    }
  });

  test("the classification is optional — its absence is read as a follow-up, the safer branch", () => {
    const parsed = RouterDecisionSchema.parse({
      action: "continue",
      session_id: "sess-1",
      request: "and the other one too",
      ack: "Beküldve.",
    });
    expect(parsed).not.toHaveProperty("request_kind", "invocation");
  });

  test("a classification outside the two kinds is not a classification", () => {
    expect(() =>
      RouterDecisionSchema.parse({
        action: "continue",
        session_id: "sess-1",
        request: "r",
        ack: "a",
        request_kind: "maybe",
      }),
    ).toThrow();
  });

  test("saturation is absent on the ordinary dispatch", () => {
    expect(DecisionLogEntrySchema.parse(entry).saturation).toBeUndefined();
  });

  test("records the measurement, the band, and the branch not taken", () => {
    const saturated = {
      ...entry,
      target_session_id: "sess-new",
      decision: { action: "new", cwd: "/Users/x/dev/tv", request: "r", ack: "a" },
      saturation: {
        session_id: "sess-1",
        tokens: 174_542,
        window: 200_000,
        ratio: 0.8727,
        source: "pool",
        band: "hard",
        outcome: "diverted-to-new",
        rejected: {
          action: "continue",
          session_id: "sess-1",
          spoken: "continue in the session that was already full",
        },
      },
    };
    const parsed = DecisionLogEntrySchema.parse(saturated);
    expect(parsed.saturation?.band).toBe("hard");
    expect(parsed.saturation?.rejected.action).toBe("continue");
    // The rejected branch is stored addressably, so "no, keep the old one" has something
    // to execute rather than a sentence to re-derive.
    expect(parsed.saturation?.rejected).toMatchObject({ session_id: "sess-1" });
  });

  test("the rejected branch can be a placement instead of a session", () => {
    const compacted = {
      ...entry,
      saturation: {
        session_id: "sess-1",
        tokens: 160_000,
        window: 200_000,
        ratio: 0.8,
        source: "transcript",
        band: "hard",
        outcome: "compacted-then-continued",
        rejected: { action: "new", cwd: "/Users/x/dev/tv", spoken: "start a fresh session" },
      },
    };
    expect(DecisionLogEntrySchema.parse(compacted).saturation?.rejected.action).toBe("new");
  });

  test("a rejected continue must name a session and a rejected new must name a directory", () => {
    const base = {
      session_id: "sess-1",
      tokens: 1,
      window: 2,
      ratio: 0.5,
      source: "pool",
      band: "soft",
      outcome: "diverted-to-new",
    };
    for (const rejected of [
      { action: "continue", spoken: "no session named" },
      { action: "new", spoken: "no cwd named" },
    ]) {
      expect(() =>
        DecisionLogEntrySchema.parse({ ...entry, saturation: { ...base, rejected } }),
      ).toThrow();
    }
  });

  test("an outcome outside the ladder's branches is not an outcome", () => {
    const bogus = {
      ...entry,
      saturation: {
        session_id: "sess-1",
        tokens: 1,
        window: 2,
        ratio: 0.5,
        source: "pool",
        band: "soft",
        outcome: "improvised",
        rejected: { action: "continue", session_id: "sess-1", spoken: "x" },
      },
    };
    expect(() => DecisionLogEntrySchema.parse(bogus)).toThrow();
  });
});
