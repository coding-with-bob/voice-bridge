import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bandFor,
  fillFromPool,
  fillFromTranscript,
  HARD_FILL,
  readFill,
  SOFT_FILL,
  type Fill,
} from "../../src/router/saturation.ts";
import type { PoolSession } from "../../src/omnigent/parse.ts";

let projects: string;

beforeEach(() => {
  projects = mkdtempSync(join(tmpdir(), "bob-saturation-"));
});

afterEach(() => {
  rmSync(projects, { recursive: true, force: true });
});

function session(overrides: Partial<PoolSession> = {}): PoolSession {
  return {
    id: "sess-1",
    title: null,
    workspace: null,
    status: "idle",
    agent_name: "claude-native-ui",
    created_at: 0,
    updated_at: null,
    archived: false,
    host_id: "h1",
    pending_elicitations: 0,
    external_session_id: null,
    context_tokens: null,
    context_window: null,
    ...overrides,
  };
}

/**
 * Writes a transcript under a workspace slug directory, the way Claude Code lays them out:
 * `<projects>/<slug>/<external-session-id>.jsonl`. The slug is irrelevant to the reader —
 * it finds the file by session id — so the fixtures use an arbitrary one.
 */
function writeTranscript(externalId: string, rows: Array<Record<string, unknown>>): void {
  const dir = join(projects, "-Users-someone-dev-thing");
  mkdirSync(dir, { recursive: true });
  const lines = rows.map((row) => JSON.stringify(row)).join("\n");
  writeFileSync(join(dir, `${externalId}.jsonl`), rows.length === 0 ? "" : `${lines}\n`, "utf8");
}

/** An assistant row carrying usage, shaped like the real thing. */
function assistantRow(
  model: string,
  usage: { input?: number; cacheRead?: number; cacheCreate?: number },
): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      model,
      usage: {
        input_tokens: usage.input ?? 0,
        cache_read_input_tokens: usage.cacheRead ?? 0,
        cache_creation_input_tokens: usage.cacheCreate ?? 0,
        output_tokens: 42,
      },
    },
  };
}

/**
 * The row that killed the naive reader. When a turn dies on "Prompt is too long", the last
 * usage-bearing row in the transcript is a `<synthetic>` one whose every counter is zero —
 * so "the last usage line" reads 0% on precisely the session that is full.
 * Copied from the shape of session c9983821-… on 2026-08-30.
 */
const SYNTHETIC_TAIL = assistantRow("<synthetic>", {});

describe("fillFromPool", () => {
  test("reads the fill the pool already publishes", () => {
    const fill = fillFromPool(session({ context_tokens: 174_542, context_window: 200_000 }));
    expect(fill).toEqual({
      tokens: 174_542,
      window: 200_000,
      ratio: 174_542 / 200_000,
      source: "pool",
    });
  });

  test("a 1M window is read as 1M, never assumed to be 200k", () => {
    const fill = fillFromPool(session({ context_tokens: 95_438, context_window: 1_000_000 }));
    expect(fill?.window).toBe(1_000_000);
    expect(fill?.ratio).toBeCloseTo(0.0954, 4);
  });

  test("no counters means no reading, not a zero", () => {
    expect(fillFromPool(session())).toBeNull();
  });

  test("a window of zero is not a divisor", () => {
    expect(fillFromPool(session({ context_tokens: 10, context_window: 0 }))).toBeNull();
  });
});

describe("fillFromTranscript", () => {
  test("reads the last usage row, summing input and both cache counters", () => {
    writeTranscript("ext-1", [
      assistantRow("claude-opus-5", { input: 5, cacheRead: 10 }),
      assistantRow("claude-opus-5", { input: 12, cacheRead: 100_000, cacheCreate: 30_000 }),
    ]);
    expect(fillFromTranscript("ext-1", projects)).toEqual({
      tokens: 130_012,
      window: 200_000,
      ratio: 130_012 / 200_000,
      source: "transcript",
    });
  });

  test("a trailing <synthetic> row is skipped, not read as an empty context", () => {
    writeTranscript("ext-2", [
      assistantRow("claude-opus-5", { input: 42, cacheRead: 174_500 }),
      SYNTHETIC_TAIL,
      { type: "system", subtype: "turn_duration", durationMs: 280_165 },
      { type: "user", message: { role: "user", content: "hello?" } },
    ]);
    const fill = fillFromTranscript("ext-2", projects);
    expect(fill?.tokens).toBe(174_542);
    expect(fill?.ratio).toBeCloseTo(0.8727, 4);
  });

  test("the [1m] model suffix means a million-token window", () => {
    writeTranscript("ext-3", [assistantRow("claude-opus-5[1m]", { input: 500, cacheRead: 249_500 })]);
    expect(fillFromTranscript("ext-3", projects)).toEqual({
      tokens: 250_000,
      window: 1_000_000,
      ratio: 0.25,
      source: "transcript",
    });
  });

  test("rows without usage are not a reading", () => {
    writeTranscript("ext-4", [
      { type: "user", message: { role: "user", content: "no usage here" } },
      { type: "file-history-snapshot", messageId: "m1" },
    ]);
    expect(fillFromTranscript("ext-4", projects)).toBeNull();
  });

  test("an empty transcript is null, never a crash", () => {
    writeTranscript("ext-5", []);
    expect(fillFromTranscript("ext-5", projects)).toBeNull();
  });

  test("a transcript that is not there is null, never a crash", () => {
    expect(fillFromTranscript("ext-absent", projects)).toBeNull();
  });

  test("an unparseable line is skipped rather than failing the whole read", () => {
    const dir = join(projects, "-Users-someone-dev-thing");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "ext-6.jsonl"),
      `{not json at all\n${JSON.stringify(assistantRow("claude-opus-5", { input: 1_000 }))}\n`,
      "utf8",
    );
    expect(fillFromTranscript("ext-6", projects)?.tokens).toBe(1_000);
  });

  test("an all-zero usage row is not a reading — a full session must not read as empty", () => {
    writeTranscript("ext-7", [SYNTHETIC_TAIL]);
    expect(fillFromTranscript("ext-7", projects)).toBeNull();
  });
});

describe("readFill", () => {
  test("the pool's own number is preferred — it needs no file and no mapping", () => {
    writeTranscript("ext-8", [assistantRow("claude-opus-5", { input: 1 })]);
    const fill = readFill(
      session({ external_session_id: "ext-8", context_tokens: 120_000, context_window: 200_000 }),
      { projectsDir: projects },
    );
    expect(fill?.source).toBe("pool");
    expect(fill?.tokens).toBe(120_000);
  });

  test("without pool counters it falls back to the transcript", () => {
    writeTranscript("ext-9", [assistantRow("claude-opus-5", { input: 150_000 })]);
    const fill = readFill(session({ external_session_id: "ext-9" }), { projectsDir: projects });
    expect(fill).toEqual({
      tokens: 150_000,
      window: 200_000,
      ratio: 0.75,
      source: "transcript",
    });
  });

  test("no counters and no external id is an unknown fill, not a zero one", () => {
    expect(readFill(session(), { projectsDir: projects })).toBeNull();
  });
});

describe("bandFor", () => {
  test("the thresholds are where the design put them", () => {
    expect(SOFT_FILL).toBe(0.6);
    expect(HARD_FILL).toBe(0.75);
  });

  test("below the soft threshold routing is untouched", () => {
    expect(bandFor(0)).toBe("clear");
    expect(bandFor(0.59)).toBe("clear");
  });

  test("the soft band is closed at its start and open at its end", () => {
    expect(bandFor(0.6)).toBe("soft");
    expect(bandFor(0.61)).toBe("soft");
    expect(bandFor(0.74)).toBe("soft");
  });

  test("the hard band starts at the hard threshold itself", () => {
    expect(bandFor(0.75)).toBe("hard");
    expect(bandFor(0.76)).toBe("hard");
    expect(bandFor(1)).toBe("hard");
  });

  test("an unknown fill is not a band — it must not be guessed at", () => {
    expect(bandFor(null)).toBe("clear");
  });
});

describe("Fill is a reading, not an estimate", () => {
  test("the pool number and the transcript number are the same measurement", () => {
    // Measured 2026-08-30 against two live sessions: the pool label equals the transcript
    // sum exactly (delta 0) on both a 200k and a 1M session. The fallback is therefore a
    // second route to one number, not a second opinion about it.
    writeTranscript("ext-10", [assistantRow("claude-opus-5", { input: 174_542 })]);
    const fromTranscript = fillFromTranscript("ext-10", projects) as Fill;
    const fromPool = fillFromPool(
      session({ context_tokens: 174_542, context_window: 200_000 }),
    ) as Fill;
    expect(fromTranscript.tokens).toBe(fromPool.tokens);
    expect(fromTranscript.ratio).toBe(fromPool.ratio);
  });
});
