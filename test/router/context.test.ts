import { describe, expect, test } from "bun:test";
import { buildContext, type ContextInput } from "../../src/router/context.ts";
import type { PoolSession } from "../../src/omnigent/parse.ts";
import type { SpokenLogEntry } from "../../src/contracts/spoken-log.ts";
import type { InterruptionRecord } from "../../src/contracts/playback.ts";
import type { DecisionLogEntry } from "../../src/contracts/decision.ts";
import type { ProjectDir } from "../../src/router/projects.ts";

const NOW = new Date("2026-08-15T12:00:00.000Z");
const minutesAgo = (minutes: number) => Math.floor(NOW.getTime() / 1000) - minutes * 60;
const daysAgo = (days: number) => Math.floor(NOW.getTime() / 1000) - days * 86_400;

const session = (overrides: Partial<PoolSession> & { id: string }): PoolSession => ({
  title: "a session",
  workspace: "/Users/sam/dev/website",
  status: "idle",
  agent_name: "claude-native-ui",
  created_at: minutesAgo(60),
  updated_at: minutesAgo(10),
  archived: false,
  host_id: "h1",
  pending_elicitations: 0,
  external_session_id: null,
  context_tokens: null,
  context_window: null,
  ...overrides,
});

const spoken = (session_id: string | null, text: string, minutes: number): SpokenLogEntry => ({
  ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
  session_id,
  text,
  voice: "Samantha",
  engine: "say",
});

const input = (overrides: Partial<ContextInput> = {}): ContextInput => ({
  sessions: [],
  spoken: [],
  dispatches: [],
  projectsRoot: "/Users/sam/dev",
  sessionModels: ["claude-opus-5", "claude-fable-5"],
  sessionModel: "claude-opus-5",
  projectDirs: [
    { name: "website", last_activity_ms: null, description: null },
    { name: "pipeline", last_activity_ms: null, description: null },
  ],
  homeDir: "/Users/sam/bob",
  followupWindowMin: 30,
  candidateWindowDays: 14,
  now: NOW,
  ...overrides,
});

describe("candidate selection", () => {
  test("keeps sessions active inside the candidate window, newest first", () => {
    const context = buildContext(
      input({
        sessions: [
          session({ id: "old", updated_at: daysAgo(5) }),
          session({ id: "fresh", updated_at: minutesAgo(2) }),
        ],
      }),
    );
    expect(context.candidates.map((candidate) => candidate.id)).toEqual(["fresh", "old"]);
  });

  test("drops sessions that fell out of the candidate window", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "ancient", updated_at: daysAgo(30) })] }),
    );
    expect(context.candidates).toEqual([]);
  });

  test("drops archived sessions", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "shelved", archived: true })] }),
    );
    expect(context.candidates).toEqual([]);
  });

  test("drops failed sessions — they cannot accept a message", () => {
    const context = buildContext(input({ sessions: [session({ id: "dead", status: "failed" })] }));
    expect(context.candidates).toEqual([]);
  });

  test("keeps waiting sessions — one parked on a question is a likely target for 'yes, do it'", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "asking", status: "waiting" })] }),
    );
    expect(context.candidates[0]!.status).toBe("waiting");
  });

  test("falls back to created_at when a session was never updated", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "new", updated_at: null, created_at: minutesAgo(5) })] }),
    );
    expect(context.candidates[0]!.minutes_since_active).toBe(5);
  });

  test("carries the metadata routing decides on", () => {
    const context = buildContext(
      input({
        sessions: [
          session({ id: "s1", title: "subtitle pipeline", workspace: "/Users/sam/dev/website" }),
        ],
      }),
    );
    expect(context.candidates[0]).toMatchObject({
      id: "s1",
      title: "subtitle pipeline",
      workspace: "/Users/sam/dev/website",
      status: "idle",
      minutes_since_active: 10,
    });
  });
});

describe("spoken tails", () => {
  test("attaches the last two spoken lines of each session, newest last", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        spoken: [
          spoken("s1", "first", 30),
          spoken("s1", "second", 20),
          spoken("s1", "third", 10),
          spoken("other", "not mine", 5),
        ],
      }),
    );
    expect(context.candidates[0]!.spoken_tail).toEqual(["second", "third"]);
  });

  test("a session that never spoke has an empty tail", () => {
    const context = buildContext(input({ sessions: [session({ id: "s1" })] }));
    expect(context.candidates[0]!.spoken_tail).toEqual([]);
  });

  test("sessionless lines belong to nobody", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], spoken: [spoken(null, "an ack", 5)] }),
    );
    expect(context.candidates[0]!.spoken_tail).toEqual([]);
  });
});

describe("most recent interaction — derived, never stored", () => {
  test("the latest spoken line wins when it is the most recent event", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" }), session({ id: "s2" })],
        spoken: [spoken("s1", "older", 20), spoken("s2", "newer", 5)],
      }),
    );
    expect(context.most_recent).toMatchObject({
      session_id: "s2",
      kind: "spoken",
      minutes_ago: 5,
      within_followup_window: true,
    });
  });

  test("a dispatch counts as an interaction even when nothing was spoken back yet", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" }), session({ id: "s2" })],
        spoken: [spoken("s1", "spoke", 20)],
        dispatches: [
          { session_id: "s2", ts: new Date(NOW.getTime() - 3 * 60_000).toISOString() },
        ],
      }),
    );
    expect(context.most_recent).toMatchObject({ session_id: "s2", kind: "dispatch" });
  });

  test("outside the follow-up window it is reported but flagged", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], spoken: [spoken("s1", "long ago", 90)] }),
    );
    expect(context.most_recent).toMatchObject({
      session_id: "s1",
      minutes_ago: 90,
      within_followup_window: false,
    });
  });

  test("an interaction with a session no longer in the pool is not offered as a target", () => {
    const context = buildContext(input({ sessions: [], spoken: [spoken("deleted", "gone", 2)] }));
    expect(context.most_recent).toBeNull();
  });

  test("no history at all means no most-recent interaction", () => {
    expect(buildContext(input({ sessions: [session({ id: "s1" })] })).most_recent).toBeNull();
  });
});

describe("the barge-in bias is only offered while it is fresh", () => {
  const interruption = (minutes: number, sessionId: string | null = "s1"): InterruptionRecord => ({
    ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
    session_id: sessionId,
    answer_id: "a-1",
    interrupted_text: "The half that was never heard.",
    unplayed_texts: [],
  });

  const dispatch = (session_id: string, minutes: number) => ({
    ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
    session_id,
  });

  test("a recent cut to an addressable session is offered", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], interruption: interruption(1) }),
    );
    expect(context.interruption?.interrupted_text).toBe("The half that was never heard.");
    expect(context.digest).toContain("barge-in");
  });

  test("an hour-old barge-in must not haunt an unrelated request", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        followupWindowMin: 30,
        interruption: interruption(60),
      }),
    );
    expect(context.interruption).toBeNull();
    expect(context.digest).not.toContain("barge-in");
  });

  test("a dispatch after the cut has already consumed it — the bias is for the next utterance", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        interruption: interruption(5),
        dispatches: [dispatch("s1", 2)],
      }),
    );
    expect(context.interruption).toBeNull();
  });

  test("a dispatch from before the cut leaves the bias standing", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        interruption: interruption(2),
        dispatches: [dispatch("s1", 9)],
      }),
    );
    expect(context.interruption).not.toBeNull();
  });

  test("a cut to a session that has left the pool is not offered — it cannot be addressed", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s2" })], interruption: interruption(1, "s1") }),
    );
    expect(context.interruption).toBeNull();
  });

  test("a sessionless cut — an interrupted router ack — biases nothing", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], interruption: interruption(1, null) }),
    );
    expect(context.interruption).toBeNull();
  });

  test("no interruption at all is the ordinary case", () => {
    expect(buildContext(input({ sessions: [session({ id: "s1" })] })).interruption).toBeNull();
  });
});

describe("a parked request stays offered until it is answered or goes stale", () => {
  const parked = (
    minutes: number,
    overrides: Partial<DecisionLogEntry> = {},
  ): DecisionLogEntry => ({
    ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
    utterance: "run the inbox triage, only the rules and the daily brief",
    context_digest: "d",
    decision: { action: "clarify", question: "That one waits for approvals; say new session." },
    decision_as_routed: {
      action: "continue",
      session_id: "s1",
      request: "Run the inbox triage, only the rules and the daily brief",
      ack: "Sent to the inbox session.",
      request_kind: "invocation",
    },
    permission_guard: { session_id: "s1", outcome: "parked" },
    latency_ms: 900,
    model: "claude-opus-5",
    target_session_id: null,
    executed: false,
    reachback: false,
    peeked: false,
    fallback: false,
    ...overrides,
  });

  const dispatched = (minutes: number, overrides: Partial<DecisionLogEntry> = {}) =>
    ({
      ...parked(minutes),
      decision: { action: "new", cwd: "/Users/sam/dev/website", request: "r", ack: "a" },
      decision_as_routed: undefined,
      permission_guard: undefined,
      target_session_id: "fresh",
      executed: true,
      ...overrides,
    }) as DecisionLogEntry;

  test("offers what was parked, where it was headed, and what was said about it", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], decisions: [parked(2)] }),
    );
    expect(context.parked).toMatchObject({
      minutes_ago: 2,
      session_id: "s1",
      request: "Run the inbox triage, only the rules and the daily brief",
      question: "That one waits for approvals; say new session.",
    });
  });

  test("a park older than the follow-up window has gone stale and is not offered", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], decisions: [parked(45)] }),
    );
    expect(context.parked).toBeNull();
  });

  test("a park a later decision answered is not offered again", () => {
    const park = parked(5);
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        decisions: [park, dispatched(4, { resolves_park: park.ts })],
      }),
    );
    expect(context.parked).toBeNull();
  });

  test("an unrelated dispatch inside the window leaves it standing — a park is a question, not a bias", () => {
    const context = buildContext(
      input({ sessions: [session({ id: "s1" })], decisions: [parked(5), dispatched(4)] }),
    );
    expect(context.parked).not.toBeNull();
  });

  test("the newest standing park is the one offered", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        decisions: [
          parked(10, { utterance: "older" }),
          parked(2, {
            decision_as_routed: {
              action: "continue",
              session_id: "s1",
              request: "the newer one",
              ack: "a",
            },
          }),
        ],
      }),
    );
    expect(context.parked?.request).toBe("the newer one");
  });

  test("a park whose target has left the pool is not offered — there is nothing to be kept away from", () => {
    expect(buildContext(input({ sessions: [], decisions: [parked(2)] })).parked).toBeNull();
  });

  test("the workspace becomes a placement only when it is one the router may actually use", () => {
    const offered = buildContext(
      input({
        sessions: [session({ id: "s1", workspace: "/Users/sam/dev/website" })],
        decisions: [parked(2)],
      }),
    );
    expect(offered.parked?.placement).toBe("/Users/sam/dev/website");

    // The live shape of the 2026-08-31 park: a UI-born session sitting in the OS home,
    // which is neither a project directory nor bob's own home.
    const unofferable = buildContext(
      input({ sessions: [session({ id: "s1", workspace: "/Users/sam" })], decisions: [parked(2)] }),
    );
    expect(unofferable.parked?.placement).toBeNull();
    expect(unofferable.parked?.workspace).toBe("/Users/sam");
  });

  test("falls back to the raw utterance when the entry predates decision_as_routed", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        decisions: [parked(2, { decision_as_routed: undefined })],
      }),
    );
    expect(context.parked?.request).toBe("run the inbox triage, only the rules and the daily brief");
  });

  test("no park, no offer", () => {
    expect(buildContext(input({ sessions: [session({ id: "s1" })] })).parked).toBeNull();
  });
});

describe("digest", () => {
  test("summarises what the model was shown, for the decision log", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" }), session({ id: "s2" })],
        spoken: [spoken("s1", "hello", 4)],
      }),
    );
    expect(context.digest).toContain("2 candidates");
    expect(context.digest).toContain("s1");
    expect(context.digest).toContain("4m ago");
  });

  test("names a standing park, so a forensic read sees the question was open", () => {
    const context = buildContext(
      input({
        sessions: [session({ id: "s1" })],
        decisions: [
          {
            ts: new Date(NOW.getTime() - 3 * 60_000).toISOString(),
            utterance: "u",
            context_digest: "d",
            decision: { action: "clarify", question: "q" },
            permission_guard: { session_id: "s1", outcome: "parked" },
            latency_ms: 1,
            model: "m",
            target_session_id: null,
            executed: false,
            reachback: false,
            peeked: false,
            fallback: false,
          },
        ],
      }),
    );
    expect(context.digest).toContain("park standing");
  });

  test("says so plainly when the pool is empty", () => {
    expect(buildContext(input()).digest).toContain("0 candidates");
    expect(buildContext(input()).digest).toContain("no recent interaction");
  });
});

describe("project staleness is derived, not stored", () => {
  const dir = (name: string, daysQuiet: number | null): ProjectDir => ({
    name,
    last_activity_ms: daysQuiet === null ? null : NOW.getTime() - daysQuiet * 86_400_000,
    description: null,
  });

  const routedTo = (
    cwd: string,
    minutes: number,
    executed = true,
    request = "Run the fetch",
  ): DecisionLogEntry => ({
    ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
    utterance: "u",
    context_digest: "d",
    decision: { action: "new", cwd, request, ack: "a" },
    latency_ms: 5,
    model: "claude-opus-5",
    target_session_id: executed ? "fresh" : null,
    executed,
    reachback: false,
    peeked: false,
    fallback: false,
  });

  test("quiet days come from the filesystem's last sign of life", () => {
    const context = buildContext(input({ projectDirs: [dir("website", 200), dir("fresh", 0)] }));
    expect(context.project_dirs).toEqual([
      { name: "website", quiet_days: 200, description: null, recent_requests: [] },
      { name: "fresh", quiet_days: 0, description: null, recent_requests: [] },
    ]);
  });

  test("a request routed there recently is life the filesystem may not show", () => {
    const context = buildContext(
      input({
        projectDirs: [dir("website", 300)],
        decisions: [routedTo("/Users/sam/dev/website", 90)],
      }),
    );
    expect(context.project_dirs).toEqual([
      {
        name: "website",
        quiet_days: 0,
        description: null,
        recent_requests: ["Run the fetch"],
      },
    ]);
  });

  test("a route that never executed proves nothing, and neither does another project's", () => {
    const context = buildContext(
      input({
        projectDirs: [dir("website", 300)],
        decisions: [
          routedTo("/Users/sam/dev/website", 60, false),
          routedTo("/Users/sam/dev/pipeline", 30),
        ],
      }),
    );
    expect(context.project_dirs).toEqual([
      { name: "website", quiet_days: 300, description: null, recent_requests: [] },
    ]);
  });

  test("no reading at all is unknown, not ancient", () => {
    const context = buildContext(input({ projectDirs: [dir("website", null)] }));
    expect(context.project_dirs).toEqual([
      { name: "website", quiet_days: null, description: null, recent_requests: [] },
    ]);
  });
});

describe("what went to a project before is its routing history", () => {
  const dir = (name: string): ProjectDir => ({
    name,
    last_activity_ms: null,
    description: null,
  });

  const newTo = (
    cwd: string,
    minutes: number,
    request: string,
    overrides: Partial<DecisionLogEntry> = {},
  ): DecisionLogEntry => ({
    ts: new Date(NOW.getTime() - minutes * 60_000).toISOString(),
    utterance: "u",
    context_digest: "d",
    decision: { action: "new", cwd, request, ack: "a" },
    latency_ms: 5,
    model: "claude-opus-5",
    target_session_id: "born",
    executed: true,
    reachback: false,
    peeked: false,
    fallback: false,
    ...overrides,
  });

  test("the newest requests routed there, capped at two, newest first", () => {
    const context = buildContext(
      input({
        projectDirs: [dir("tv")],
        decisions: [
          newTo("/Users/sam/dev/tv", 300, "oldest"),
          newTo("/Users/sam/dev/tv", 200, "older"),
          newTo("/Users/sam/dev/tv", 100, "newest"),
        ],
      }),
    );
    expect(context.project_dirs[0]!.recent_requests).toEqual(["newest", "older"]);
  });

  test("a corrected route is not evidence — the person said it was wrong", () => {
    const wrong = newTo("/Users/sam/dev/tv", 100, "wrong one");
    const undo: DecisionLogEntry = {
      ...newTo("/Users/sam/dev/tv", 50, "unused"),
      decision: { action: "undo", corrects: "x1", ack: "Rendben." },
      target_session_id: null,
      executed: false,
      correction: { of_session_id: "born", of_ts: wrong.ts, outcome: "deleted" },
    };
    const context = buildContext(
      input({ projectDirs: [dir("tv")], decisions: [wrong, undo] }),
    );
    expect(context.project_dirs[0]!.recent_requests).toEqual([]);
  });

  test("a continue into a session living in the project counts as its history too", () => {
    const context = buildContext(
      input({
        projectDirs: [dir("tv")],
        sessions: [session({ id: "s-tv", workspace: "/Users/sam/dev/tv" })],
        decisions: [
          {
            ...newTo("/Users/sam/dev/ignored", 40, "unused"),
            decision: {
              action: "continue",
              session_id: "s-tv",
              request: "and the second season too",
              ack: "a",
              request_kind: "follow-up",
            },
            target_session_id: "s-tv",
          },
        ],
      }),
    );
    expect(context.project_dirs[0]!.recent_requests).toEqual(["and the second season too"]);
  });

  test("identical repeats collapse — a workflow run daily is one line of vocabulary", () => {
    const context = buildContext(
      input({
        projectDirs: [dir("tv")],
        decisions: [
          newTo("/Users/sam/dev/tv", 300, "Run the fetch episodes workflow"),
          newTo("/Users/sam/dev/tv", 100, "Run the fetch episodes workflow"),
        ],
      }),
    );
    expect(context.project_dirs[0]!.recent_requests).toEqual(["Run the fetch episodes workflow"]);
  });

  test("the description travels from the directory listing onto the entry", () => {
    const context = buildContext(
      input({
        projectDirs: [{ name: "tv", last_activity_ms: null, description: "TV Time → Trakt" }],
      }),
    );
    expect(context.project_dirs[0]!.description).toBe("TV Time → Trakt");
  });
});
