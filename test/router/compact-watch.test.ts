import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIRST_LOOK_MS,
  SECOND_LOOK_MS,
  look,
  watchCompaction,
  type CompactWatchInput,
} from "../../src/router/compact-watch.ts";
import { pathsFor } from "../../src/config/load.ts";
import { DecisionLogEntrySchema, type Saturation } from "../../src/contracts/decision.ts";
import type { PoolSession } from "../../src/omnigent/parse.ts";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-watch-"));
  mkdirSync(join(home, "logs"), { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const before: Saturation = {
  session_id: "s1",
  tokens: 174_542,
  window: 200_000,
  ratio: 0.8727,
  source: "pool",
  band: "hard",
  outcome: "compacted-then-continued",
  rejected: { action: "new", cwd: "/Users/sam/dev/tv", spoken: "start a fresh session instead" },
};

function session(tokens: number | null): PoolSession {
  return {
    id: "s1",
    title: null,
    workspace: null,
    status: "idle",
    agent_name: null,
    created_at: 0,
    updated_at: null,
    archived: false,
    host_id: null,
    pending_elicitations: 0,
    external_session_id: null,
    context_tokens: tokens,
    context_window: tokens === null ? null : 200_000,
  };
}

/** Answers each look in turn, so a row can script "still running, then done". */
function poolReturning(...perLook: Array<PoolSession[] | Error>) {
  let call = 0;
  return {
    listSessions: async () => {
      const answer = perLook[Math.min(call, perLook.length - 1)]!;
      call += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    get calls() {
      return call;
    },
  };
}

function harness(client: { listSessions: () => Promise<PoolSession[]> }) {
  const spoken: string[] = [];
  const waited: number[] = [];
  const input: CompactWatchInput = {
    sessionId: "s1",
    before,
    omnigentUrl: "http://127.0.0.1:6767",
    decisionLogPath: pathsFor(home).decisionLog,
    failedText: "The compaction in session {session} did not finish. Fresh session instead?",
    ofTs: "2026-08-30T10:00:00.000Z",
  };
  const run = () =>
    watchCompaction(input, {
      client,
      speak: async (text) => {
        spoken.push(text);
      },
      // Time is scripted, not slept: the real waits are three minutes.
      wait: async (ms) => {
        waited.push(ms);
      },
      now: () => new Date("2026-08-30T10:03:00.000Z"),
    });
  return { run, spoken, waited, input };
}

function loggedEntries(): ReturnType<typeof DecisionLogEntrySchema.parse>[] {
  const raw = readFileSync(pathsFor(home).decisionLog, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => DecisionLogEntrySchema.parse(JSON.parse(line)));
}

describe("look", () => {
  test("the number coming down is the evidence — nothing else is", () => {
    // Not a status field: a session reports "idle" whether it compacted or crashed.
    expect(
      look(poolReturning([session(51_700)]), { sessionId: "s1", beforeTokens: 174_542 }),
    ).resolves.toMatchObject({ outcome: "compacted", tokens: 51_700 });
  });

  test("a number that did not move is not a compaction", () => {
    expect(
      look(poolReturning([session(174_542)]), { sessionId: "s1", beforeTokens: 174_542 }),
    ).resolves.toMatchObject({ outcome: "not-compacted" });
  });

  test("a pool that cannot be read is unreadable, never a silent success", () => {
    expect(
      look(poolReturning(new Error("connection refused")), {
        sessionId: "s1",
        beforeTokens: 174_542,
      }),
    ).resolves.toMatchObject({ outcome: "unreadable" });
  });

  test("a session that has left the pool is unreadable too", () => {
    expect(
      look(poolReturning([]), { sessionId: "s1", beforeTokens: 1 }),
    ).resolves.toMatchObject({ outcome: "unreadable" });
  });

  test("a session with no counters cannot be judged", () => {
    expect(
      look(poolReturning([session(null)]), { sessionId: "s1", beforeTokens: 1 }),
    ).resolves.toMatchObject({ outcome: "unreadable" });
  });
});

describe("watchCompaction", () => {
  test("a compaction that finished says nothing at all", async () => {
    const { run, spoken } = harness(poolReturning([session(51_700)]));
    expect(await run()).toBe("compacted");
    expect(spoken).toEqual([]);
  });

  test("but it is still recorded — a silent success and a silent bug must differ on disk", async () => {
    const { run } = harness(poolReturning([session(51_700)]));
    await run();
    const entries = loggedEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.saturation?.outcome).toBe("compacted-then-continued");
    expect(entries[0]?.context_digest).toContain("51700");
  });

  test("it looks twice, because a near-full compaction outruns the first look", async () => {
    // Measured 2026-08-30: 49% complete at one minute, done at about two. A single look at
    // 90s would have called a working compaction a failure.
    const pool = poolReturning([session(174_542)], [session(51_700)]);
    const { run, waited, spoken } = harness(pool);
    expect(await run()).toBe("compacted");
    expect(waited).toEqual([FIRST_LOOK_MS, SECOND_LOOK_MS - FIRST_LOOK_MS]);
    expect(spoken).toEqual([]);
  });

  test("the second look is the last — a stuck compaction is not waited on forever", async () => {
    const { run, waited } = harness(poolReturning([session(174_542)]));
    expect(await run()).toBe("not-compacted");
    expect(waited).toHaveLength(2);
  });

  test("a compaction that never happened speaks one actionable sentence", async () => {
    const { run, spoken } = harness(poolReturning([session(174_542)]));
    await run();
    expect(spoken).toHaveLength(1);
    // It names the session and offers the branch the router rejected, so "igen" routes
    // through the ordinary correction machinery instead of starting a fresh negotiation.
    expect(spoken[0]).toContain("s1");
    expect(spoken[0]?.toLowerCase()).toContain("fresh session");
  });

  test("an unreadable pool is a failure, spoken and recorded — never assumed to be fine", async () => {
    const { run, spoken } = harness(poolReturning(new Error("connection refused")));
    expect(await run()).toBe("unreadable");
    expect(spoken).toHaveLength(1);
    expect(loggedEntries()[0]?.saturation?.outcome).toBe("clarified");
  });

  test("the record keeps the reading the ladder acted on, so the two can be joined", async () => {
    const { run, input } = harness(poolReturning([session(174_542)]));
    await run();
    const entry = loggedEntries()[0];
    expect(entry?.saturation?.tokens).toBe(before.tokens);
    expect(entry?.saturation?.rejected).toMatchObject({ action: "new" });
    expect(entry?.utterance).toContain(input.ofTs);
  });

  test("the watch is not an interaction — recency must not see it as one", async () => {
    // executed:false and no target: otherwise the next utterance would read a background
    // check as "the session you were just talking to".
    const { run } = harness(poolReturning([session(51_700)]));
    await run();
    const entry = loggedEntries()[0];
    expect(entry?.executed).toBe(false);
    expect(entry?.target_session_id).toBeNull();
    expect(entry?.decision).toBeNull();
  });

  test("a speaker that throws still leaves the record", async () => {
    const input: CompactWatchInput = {
      sessionId: "s1",
      before,
      omnigentUrl: "http://127.0.0.1:6767",
      decisionLogPath: pathsFor(home).decisionLog,
      failedText: "failed in {session}",
      ofTs: "2026-08-30T10:00:00.000Z",
    };
    await watchCompaction(input, {
      client: poolReturning([session(174_542)]),
      speak: async () => {
        throw new Error("no audio device");
      },
      wait: async () => {},
      now: () => new Date("2026-08-30T10:03:00.000Z"),
      warn: () => {},
    });
    expect(loggedEntries()).toHaveLength(1);
  });
});
