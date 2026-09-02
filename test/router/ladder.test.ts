import { describe, expect, test } from "bun:test";
import { planForSaturation, withHandoff } from "../../src/router/ladder.ts";
import type { RoutingContext, CandidateSession } from "../../src/router/context.ts";
import type { RouterDecision } from "../../src/contracts/decision.ts";
import type { Fill } from "../../src/router/saturation.ts";

const PROJECTS = "/Users/sam/dev";
const HOME = "/Users/sam";
const placement = { projectsRoot: PROJECTS, homeDir: HOME };
const texts = { diverted: "The session was full, so I opened a new one.", compacted: "I compacted it first." };

const fill = (ratio: number, source: Fill["source"] = "pool"): Fill => ({
  tokens: Math.round(ratio * 200_000),
  window: 200_000,
  ratio,
  source,
});

function candidate(overrides: Partial<CandidateSession> = {}): CandidateSession {
  return {
    id: "s1",
    title: "fetch episodes",
    workspace: `${PROJECTS}/tv`,
    status: "idle",
    minutes_since_active: 3,
    spoken_tail: [],
    fill: null,
    ...overrides,
  };
}

function context(candidates: CandidateSession[]): RoutingContext {
  return {
    candidates,
    ledger_matches: [],
    ledger_miss: null,
    peeks: [],
    recent_exchanges: [],
    most_recent: null,
    parked: null,
    interruption: null,
    projects_root: PROJECTS,
    project_dirs: [{ name: "tv", quiet_days: null, description: null, recent_requests: [] }],
    home_dir: HOME,
    session_models: ["claude-opus-5"],
    session_model: "claude-opus-5",
    followup_window_min: 30,
    candidate_window_days: 14,
    digest: "d",
  };
}

const continueTo = (overrides: Partial<Extract<RouterDecision, { action: "continue" }>> = {}) =>
  ({
    action: "continue",
    session_id: "s1",
    request: "run the fetch episodes workflow again",
    ack: "Beküldve.",
    ...overrides,
  }) satisfies RouterDecision;

const plan = (decision: RouterDecision, candidates: CandidateSession[]) =>
  planForSaturation({ decision, context: context(candidates), placement, texts });

describe("a session with room is left entirely alone", () => {
  test("below the soft threshold nothing changes and nothing is recorded", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.59) }),
    ]);
    expect(result.decision.action).toBe("continue");
    expect(result.saturation).toBeNull();
    expect(result.compact).toBeNull();
    expect(result.ackSuffix).toBeNull();
  });

  test("a session nothing measured is treated as having room, never as full", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [candidate({ fill: null })]);
    expect(result.decision.action).toBe("continue");
    expect(result.saturation).toBeNull();
  });
});

describe("the soft band", () => {
  test("an invocation is born fresh in the same workspace", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.6) }),
    ]);
    expect(result.decision).toMatchObject({ action: "new", cwd: `${PROJECTS}/tv` });
    expect(result.saturation?.outcome).toBe("diverted-to-new");
    expect(result.ackSuffix).toBe(texts.diverted);
  });

  test("a follow-up is delivered untouched — the key negative", () => {
    // The whole ladder exists to move requests off full sessions. This is the case where it
    // must not: a follow-up outside its own conversation is a wrong answer, not a slow one.
    const result = plan(continueTo({ request_kind: "follow-up" }), [
      candidate({ fill: fill(0.7) }),
    ]);
    expect(result.decision).toMatchObject({ action: "continue", session_id: "s1" });
    expect(result.compact).toBeNull();
    expect(result.ackSuffix).toBeNull();
    // Still recorded: the threshold was crossed, and a later audit wants to see it was seen.
    expect(result.saturation?.outcome).toBe("unchanged");
  });

  test("an unclassified request is a follow-up, so it is not moved", () => {
    const result = plan(continueTo(), [candidate({ fill: fill(0.7) })]);
    expect(result.decision).toMatchObject({ action: "continue" });
  });

  test("the boundaries are where the thresholds say", () => {
    expect(plan(continueTo({ request_kind: "invocation" }), [candidate({ fill: fill(0.59) })])
      .decision.action).toBe("continue");
    expect(plan(continueTo({ request_kind: "invocation" }), [candidate({ fill: fill(0.6) })])
      .decision.action).toBe("new");
    expect(plan(continueTo({ request_kind: "invocation" }), [candidate({ fill: fill(0.61) })])
      .decision.action).toBe("new");
  });
});

describe("the hard band", () => {
  test("a follow-up is compacted, then delivered where it belongs", () => {
    const result = plan(continueTo({ request_kind: "follow-up" }), [
      candidate({ fill: fill(0.75) }),
    ]);
    expect(result.decision).toMatchObject({ action: "continue", session_id: "s1" });
    expect(result.compact).toBe("s1");
    expect(result.saturation?.outcome).toBe("compacted-then-continued");
    expect(result.ackSuffix).toBe(texts.compacted);
  });

  test("an invocation still moves rather than paying for a compaction", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.9) }),
    ]);
    expect(result.decision.action).toBe("new");
    expect(result.compact).toBeNull();
  });

  test("the boundaries are where the thresholds say", () => {
    const at = (ratio: number) =>
      plan(continueTo({ request_kind: "follow-up" }), [candidate({ fill: fill(ratio) })]).compact;
    expect(at(0.74)).toBeNull();
    expect(at(0.75)).toBe("s1");
    expect(at(0.76)).toBe("s1");
  });
});

describe("the branch not taken is stored addressably", () => {
  test("a diverted invocation stores the session it would have continued", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.8) }),
    ]);
    expect(result.saturation?.rejected).toMatchObject({
      action: "continue",
      session_id: "s1",
    });
  });

  test("a compacted follow-up stores the placement it would have been born in", () => {
    const result = plan(continueTo({ request_kind: "follow-up" }), [
      candidate({ fill: fill(0.8) }),
    ]);
    expect(result.saturation?.rejected).toMatchObject({
      action: "new",
      cwd: `${PROJECTS}/tv`,
    });
  });

  test("the measurement travels with both its operands and its source", () => {
    const result = plan(continueTo({ request_kind: "follow-up" }), [
      candidate({ fill: { tokens: 750_000, window: 1_000_000, ratio: 0.75, source: "transcript" } }),
    ]);
    expect(result.saturation).toMatchObject({
      tokens: 750_000,
      window: 1_000_000,
      source: "transcript",
      band: "hard",
    });
  });
});

describe("a workspace that cannot be an offered placement", () => {
  test("an invocation there falls to the follow-up branch rather than inventing a cwd", () => {
    // Placement is bounded to a project directory or home, because these sessions run with
    // bypassPermissions. A session living outside that vocabulary cannot be diverted, and a
    // decision naming its cwd would be refused by the executability check anyway.
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.8), workspace: "/tmp/somewhere-else" }),
    ]);
    expect(result.decision).toMatchObject({ action: "continue", session_id: "s1" });
    expect(result.compact).toBe("s1");
  });

  test("below the hard threshold it simply goes as it is", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.65), workspace: null }),
    ]);
    expect(result.decision).toMatchObject({ action: "continue" });
    expect(result.compact).toBeNull();
  });

  test("its rejected alternative names home, the one placement always available", () => {
    const result = plan(continueTo({ request_kind: "follow-up" }), [
      candidate({ fill: fill(0.8), workspace: "/tmp/somewhere-else" }),
    ]);
    expect(result.saturation?.rejected).toMatchObject({ action: "new", cwd: HOME });
  });
});

describe("actions that cannot land on a full session", () => {
  test("a new session is empty by construction", () => {
    const result = plan(
      { action: "new", cwd: `${PROJECTS}/tv`, request: "r", ack: "a" },
      [candidate({ fill: fill(0.99) })],
    );
    expect(result.saturation).toBeNull();
  });

  test("a clarify dispatches nothing, so there is nothing to protect", () => {
    const result = plan({ action: "clarify", question: "which one?" }, [
      candidate({ fill: fill(0.99) }),
    ]);
    expect(result.decision.action).toBe("clarify");
    expect(result.saturation).toBeNull();
  });

  test("a session the context does not offer is not measured", () => {
    const result = plan(continueTo({ session_id: "ghost", request_kind: "invocation" }), [
      candidate({ fill: fill(0.99) }),
    ]);
    expect(result.saturation).toBeNull();
  });
});

describe("the handoff a diverted request carries", () => {
  test("it names the run it follows and points at durable state", () => {
    const handed = withHandoff("run it again", "sess-old");
    expect(handed).toContain("run it again");
    expect(handed).toContain("previous run: session sess-old");
    expect(handed).toContain("JOURNAL.md");
  });

  test("a diverted decision carries it into the new session", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), [
      candidate({ fill: fill(0.8) }),
    ]);
    const decision = result.decision as Extract<RouterDecision, { action: "new" }>;
    expect(decision.request).toContain("previous run: session s1");
  });

  test("it says nothing about the work itself — the router does not summarise the domain", () => {
    const handed = withHandoff("fetch the episodes", "sess-old");
    expect(handed.replace("fetch the episodes", "")).not.toContain("episode");
  });
});

describe("a correction survives the rewrite", () => {
  test("a diverted decision keeps the exchange it was correcting", () => {
    const result = plan(continueTo({ request_kind: "invocation", corrects: "x2" }), [
      candidate({ fill: fill(0.8) }),
    ]);
    expect(result.decision).toMatchObject({ action: "new", corrects: "x2" });
  });
});
