import { describe, expect, test } from "bun:test";
import {
  hasBypassPermissions,
  planForPermission,
  type LaunchArgsReading,
} from "../../src/router/permission-guard.ts";
import { withHandoff } from "../../src/router/ladder.ts";
import type { RoutingContext, CandidateSession } from "../../src/router/context.ts";
import type { RouterDecision } from "../../src/contracts/decision.ts";

const PROJECTS = "/Users/sam/dev";
const HOME = "/Users/sam";
const placement = { projectsRoot: PROJECTS, homeDir: HOME };
const texts = {
  diverted: "That session would stop to wait for approvals, so I started a new one.",
  parked: "That session would stop to wait for approvals, so I didn't send it.",
};

const YOLO = ["--permission-mode", "bypassPermissions", "--model", "claude-opus-5"];

function candidate(overrides: Partial<CandidateSession> = {}): CandidateSession {
  return {
    id: "s1",
    title: "daily inbox",
    workspace: `${PROJECTS}/inbox`,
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
    project_dirs: [{ name: "inbox", quiet_days: null, description: null, recent_requests: [] }],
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
    request: "run the inbox triage",
    ack: "Sent to the inbox session.",
    ...overrides,
  }) satisfies RouterDecision;

const known = (args: string[] | null): LaunchArgsReading => ({ known: true, args });
const UNKNOWN: LaunchArgsReading = { known: false };

const plan = (
  decision: RouterDecision,
  reading: LaunchArgsReading,
  candidates: CandidateSession[] = [candidate()],
) => planForPermission({ decision, reading, context: context(candidates), placement, texts });

describe("hasBypassPermissions — reading a launch argv for the mode it carries", () => {
  test("the space-separated pair the bridge itself writes", () => {
    expect(hasBypassPermissions(YOLO)).toBe(true);
  });

  test("the =-joined form a hand-launched terminal may carry", () => {
    expect(hasBypassPermissions(["--permission-mode=bypassPermissions"])).toBe(true);
  });

  test("the dangerously flag is the same grant under another name", () => {
    expect(hasBypassPermissions(["--dangerously-skip-permissions"])).toBe(true);
  });

  test("any other mode, or no mode at all, is not bypass", () => {
    expect(hasBypassPermissions(["--permission-mode", "plan"])).toBe(false);
    expect(hasBypassPermissions(["--model", "claude-opus-5"])).toBe(false);
    expect(hasBypassPermissions([])).toBe(false);
    // A trailing flag with no value must not read the void as a mode.
    expect(hasBypassPermissions(["--permission-mode"])).toBe(false);
  });
});

describe("sessions the guard leaves entirely alone", () => {
  test("a non-continue decision dispatches nothing into an old session", () => {
    const decision: RouterDecision = {
      action: "new",
      cwd: `${PROJECTS}/inbox`,
      request: "r",
      ack: "a",
    };
    const result = plan(decision, known(null));
    expect(result.decision).toBe(decision);
    expect(result.record).toBeNull();
  });

  test("a bypass-born session takes the request as decided", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), known(YOLO));
    expect(result.decision.action).toBe("continue");
    expect(result.record).toBeNull();
    expect(result.ackSuffix).toBeNull();
  });

  test("an unreadable snapshot changes nothing: the guard acts on a measurement, never on its absence", () => {
    const result = plan(continueTo(), UNKNOWN);
    expect(result.decision.action).toBe("continue");
    expect(result.record).toBeNull();
  });
});

describe("an invocation aimed at a session that would stop for approvals", () => {
  test("is diverted to a fresh session in the same workspace, and says so", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), known(null));
    expect(result.decision).toEqual({
      action: "new",
      cwd: `${PROJECTS}/inbox`,
      request: withHandoff("run the inbox triage", "s1"),
      ack: "Sent to the inbox session.",
    });
    expect(result.record).toEqual({ session_id: "s1", outcome: "diverted-to-new" });
    expect(result.ackSuffix).toBe(texts.diverted);
  });

  test("a null argv and an argv without bypass divert alike", () => {
    const result = plan(
      continueTo({ request_kind: "invocation" }),
      known(["--permission-mode", "default"]),
    );
    expect(result.decision.action).toBe("new");
  });

  test("carries a correction target through the rewrite, like the saturation divert does", () => {
    const result = plan(continueTo({ request_kind: "invocation", corrects: "e1" }), known(null));
    expect(result.decision).toMatchObject({ action: "new", corrects: "e1" });
  });

  test("with a workspace outside the offered placements it parks instead of widening the bound", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), known(null), [
      candidate({ workspace: "/opt/somewhere-else" }),
    ]);
    expect(result.decision).toEqual({ action: "clarify", question: texts.parked });
    expect(result.record).toEqual({ session_id: "s1", outcome: "parked" });
  });

  test("with no workspace on record there is nowhere to divert to, so it parks", () => {
    const result = plan(continueTo({ request_kind: "invocation" }), known(null), [
      candidate({ workspace: null }),
    ]);
    expect(result.decision).toEqual({ action: "clarify", question: texts.parked });
  });
});

describe("a follow-up aimed at such a session", () => {
  test("is parked: the warning is spoken and nothing is sent", () => {
    const result = plan(continueTo({ request_kind: "follow-up" }), known(null));
    expect(result.decision).toEqual({ action: "clarify", question: texts.parked });
    expect(result.record).toEqual({ session_id: "s1", outcome: "parked" });
    expect(result.ackSuffix).toBeNull();
  });

  test("an unclassified request is a follow-up — the recoverable error costs a question, not a lost thread", () => {
    const result = plan(continueTo(), known(null));
    expect(result.decision).toEqual({ action: "clarify", question: texts.parked });
  });
});
