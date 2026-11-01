import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route, RouteError, type RouteDeps } from "../../src/router/route.ts";
import { interruptionNote, metadataBlock } from "../../src/router/convention.ts";
import { readDecisionEntries } from "../../src/router/decision-log.ts";
import { appendInterruption } from "../../src/say/interruptions.ts";
import { writePauseMarker } from "../../src/say/pause.ts";
import { pauseMarkerPath, type InterruptionRecord } from "../../src/contracts/playback.ts";
import { pathsFor } from "../../src/config/load.ts";
import { DEFAULT_CONFIG } from "../../src/contracts/config.ts";
import type { PoolSession } from "../../src/omnigent/parse.ts";
import type { ModelCall } from "../../src/router/model.ts";
import type { CreateSessionOptions } from "../../src/omnigent/client.ts";
import { ClipboardImageError } from "../../src/visual/clipboard.ts";
import { JEV_MODEL, type QuickLog, type QuickScores } from "../../src/contracts/quick-answer.ts";
import type { JevResult, JevState } from "../../src/router/quick/jev.ts";

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-route-"));
  workspace = join(home, "project");
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const NOW = new Date("2026-08-15T12:00:00.000Z");

/**
 * What every bridge-born session carries; the harness default, so the permission guard is
 * invisible to every test that is not about it — exactly as it is invisible in production
 * until a routed-to session turns out to have been born somewhere else.
 */
const BYPASS_ARGS = ["--permission-mode", "bypassPermissions"];

const session = (overrides: Partial<PoolSession> & { id: string }): PoolSession => ({
  title: "subtitle pipeline",
  workspace: "/Users/sam/dev/website",
  status: "idle",
  agent_name: "claude-native-ui",
  created_at: Math.floor(NOW.getTime() / 1000) - 3600,
  updated_at: Math.floor(NOW.getTime() / 1000) - 240,
  archived: false,
  host_id: "h1",
  pending_elicitations: 0,
  external_session_id: null,
  context_tokens: null,
  context_window: null,
  ...overrides,
});

const modelReturning = (raw: string): ModelCall => async () => ({ raw, latencyMs: 1234 });

function harness(overrides: Partial<RouteDeps> = {}) {
  const spoken: string[] = [];
  const messages: Array<{ id: string; text: string }> = [];
  const created: CreateSessionOptions[] = [];

  const deps: RouteDeps = {
    client: {
      listSessions: async () => [session({ id: "s1" })],
      postMessage: async (id: string, text: string) => {
        messages.push({ id, text });
        return { pendingId: null };
      },
      createSession: async (options: CreateSessionOptions) => {
        created.push(options);
        return { id: "conv_fresh" };
      },
      sessionItems: async () => [],
      interrupt: async () => {},
      deleteSession: async () => {},
      compactSession: async () => {},
      answerQuestion: async () => {},
      sessionState: async () => ({
        status: "idle" as const,
        pending_inputs: [],
        runner_online: true,
        terminal_launch_args: BYPASS_ARGS,
        pending_question: null,
      }),
    },
    config: { ...DEFAULT_CONFIG, home_dir: home },
    paths: pathsFor(home),
    modelCall: modelReturning(
      JSON.stringify({ action: "continue", session_id: "s1", request: "do it", ack: "Passing it on." }),
    ),
    conventionText: "speak on finish",
    projectsRoot: home, // `workspace` below is a direct child, i.e. an offered placement
    projectDirs: [{ name: "website", last_activity_ms: null, description: null }],
    speak: async (text: string) => void spoken.push(text),
    now: () => NOW,
    lockOptions: { pollMs: 5 },
    ...overrides,
  };

  return { deps, spoken, messages, created };
}

const logOf = () => readDecisionEntries(pathsFor(home).decisionLog, {});

describe("visual request across routing clarification", () => {
  test("the marker survives two clarifications and reaches only the answered request", async () => {
    let clock = NOW;
    const answers = [
      { action: "clarify", question: "Which session should receive the image text?" },
      { action: "clarify", question: "New session?", resolves_visual: true },
      { action: "new", cwd: workspace, request: "Read the text in the image", ack: "New session: project.", resolves_visual: true },
      { action: "new", cwd: workspace, request: "Unrelated task", ack: "New session: project." },
    ];
    const checked: number[] = [];
    let prompt = "";
    const h = harness({
      imageChangeCount: 42,
      assertImageAvailable: (count) => { checked.push(count); },
      now: () => clock,
      modelCall: async (input) => {
        prompt = input.user;
        return { raw: JSON.stringify(answers.shift()), latencyMs: 1 };
      },
    });
    await route("Read this text in the selected image", h.deps);
    expect(logOf().at(-1)?.visual?.change_count).toBe(42);
    expect(h.messages).toHaveLength(0);

    h.deps.imageChangeCount = undefined;
    clock = new Date(clock.getTime() + 60_000);
    await route("individuat", h.deps);
    expect(prompt).toContain("PENDING VISUAL REQUEST");
    expect(logOf().at(-1)?.visual?.origin_ts).toBe(logOf()[0]!.ts);

    clock = new Date(clock.getTime() + 60_000);
    await route("I said start a new session", h.deps);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]!.text).toContain("bob image-check 42");
    expect(h.messages[0]!.text).toContain("then inspect the image on the clipboard");
    expect(logOf().at(-1)?.resolves_visual).toBe(logOf()[0]!.ts);
    expect(checked).toEqual([42]);

    clock = new Date(clock.getTime() + 60_000);
    await route("Unrelated task", h.deps);
    expect(prompt).not.toContain("PENDING VISUAL REQUEST");
    expect(h.messages[1]!.text).not.toContain("[bob image:");
  });

  test("a replaced image blocks a clarified dispatch", async () => {
    let clock = NOW;
    const answers = [
      { action: "clarify", question: "Which session?" },
      { action: "continue", session_id: "s1", request: "Read the image text", ack: "Sent to session.", resolves_visual: true },
    ];
    const h = harness({
      imageChangeCount: 42,
      now: () => clock,
      modelCall: async () => ({ raw: JSON.stringify(answers.shift()), latencyMs: 1 }),
      assertImageAvailable: () => { throw new ClipboardImageError("image replaced"); },
    });
    await route("Read the image text", h.deps);
    h.deps.imageChangeCount = undefined;
    clock = new Date(clock.getTime() + 60_000);
    await expect(route("start in that session", h.deps)).rejects.toThrow(ClipboardImageError);
    expect(h.messages).toEqual([]);
  });

  test("unrelated speech while a visual clarification stands carries no image", async () => {
    let clock = NOW;
    const answers = [
      { action: "clarify", question: "Which session?" },
      { action: "new", cwd: workspace, request: "Check tomorrow's calendar", ack: "New session: project." },
    ];
    const h = harness({
      imageChangeCount: 42,
      now: () => clock,
      modelCall: async () => ({ raw: JSON.stringify(answers.shift()), latencyMs: 1 }),
    });
    await route("Read this image text", h.deps);
    h.deps.imageChangeCount = undefined;
    clock = new Date(clock.getTime() + 60_000);
    await route("Check tomorrow's calendar", h.deps);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]!.text).not.toContain("[bob image:");
    expect(logOf().at(-1)?.visual).toBeUndefined();
  });

  test("a fresh visual capture hides an older pending request from the router", async () => {
    let clock = NOW;
    let seenPrompt = "";
    const answers = [
      { action: "clarify", question: "Which session?" },
      { action: "new", cwd: workspace, request: "Describe the new diagram", ack: "New session: project." },
    ];
    const h = harness({
      imageChangeCount: 42,
      now: () => clock,
      modelCall: async (input) => {
        seenPrompt = input.user;
        return { raw: JSON.stringify(answers.shift()), latencyMs: 1 };
      },
    });
    await route("Read this image text", h.deps);
    clock = new Date(clock.getTime() + 60_000);
    h.deps.imageChangeCount = 43;
    await route("Describe the new diagram", h.deps);
    expect(seenPrompt).not.toContain("PENDING VISUAL REQUEST");
    expect(h.messages[0]!.text).toContain("bob image-check 43");
    expect(h.messages[0]!.text).toContain("Describe the new diagram");
    expect(h.messages[0]!.text).not.toContain("Read this image text");
  });
});

describe("route — continue", () => {
  test("delivers the request and speaks the ack", async () => {
    const { deps, spoken, messages } = harness();
    const result = await route("and the other one too", deps);

    expect(result.decision.action).toBe("continue");
    expect(messages).toEqual([{ id: "s1", text: `${metadataBlock("s1", DEFAULT_CONFIG.owner_name)}\n\ndo it` }]);
    expect(spoken).toEqual(["Passing it on."]);
    expect(result.executed).toBe(true);
    expect(result.target_session_id).toBe("s1");
  });

  test("the decision entry is on disk before the ack starts playing", async () => {
    // A long playback queue may hold the ack for minutes (the lock ceiling is generous on
    // purpose since content-length speech exists); the next routing must not wait for the
    // ack to see this decision in its context.
    let entriesWhenAckSpoke = -1;
    const { deps } = harness({
      speak: async () => void (entriesWhenAckSpoke = logOf().length),
    });
    await route("and the other one too", deps);
    expect(entriesWhenAckSpoke).toBe(1);
  });

  test("logs the decision with everything needed to reconstruct it later", async () => {
    const { deps } = harness();
    await route("and the other one too", deps);

    const [entry] = logOf();
    expect(entry).toMatchObject({
      utterance: "and the other one too",
      target_session_id: "s1",
      executed: true,
      fallback: false,
      reachback: false,
      peeked: false,
      latency_ms: 1234,
      model: DEFAULT_CONFIG.router_model,
      // The target was idle when we dispatched — the fact a later correction's interrupt
      // proof rests on, recorded here because it cannot be reconstructed afterwards.
      target_status_at_dispatch: "idle",
    });
    expect(entry!.context_digest).toContain("1 candidates");
  });
});

describe("route — new", () => {
  test("creates in the chosen workspace and prefixes the id block", async () => {
    const { deps, created, messages } = harness({
      modelCall: modelReturning(
        JSON.stringify({ action: "new", cwd: workspace, request: "summarise it", ack: "Starting." }),
      ),
    });
    const result = await route("summarise the readme", deps);

    expect(created[0]).toMatchObject({
      workspace,
      permissionMode: "bypassPermissions",
      appendSystemPrompt: "speak on finish",
    });
    expect(messages[0]!.text).toContain("your session id is conv_fresh");
    expect(messages[0]!.text.endsWith("summarise it")).toBe(true);
    expect(result.target_session_id).toBe("conv_fresh");
  });

  test("the new session's id is what lands in the log, not the cwd", async () => {
    const { deps } = harness({
      modelCall: modelReturning(
        JSON.stringify({ action: "new", cwd: workspace, request: "r", ack: "Starting." }),
      ),
    });
    await route("x", deps);
    expect(logOf()[0]!.target_session_id).toBe("conv_fresh");
    // A session this decision created: its first turn is ours by construction.
    expect(logOf()[0]!.target_status_at_dispatch).toBe("new");
  });

  test("a request that answered a pending question says so in the log", async () => {
    const answered: string[] = [];
    const base = harness();
    const { deps, messages } = harness({
      client: {
        ...base.deps.client,
        sessionState: async () => ({
          status: "running" as const,
          pending_inputs: [],
          runner_online: true,
          terminal_launch_args: BYPASS_ARGS,
          pending_question: { elicitation_id: "elicit_1", questions: ["Which color?"] },
        }),
        answerQuestion: async (_id: string, elicitationId: string) => void answered.push(elicitationId),
      },
    });
    await route("make it purple", deps);
    expect(answered).toEqual(["elicit_1"]);
    expect(messages).toEqual([]);
    // The revisit trigger for this path is a misread answer — findable only if logged.
    expect(logOf()[0]!.delivery).toBe("answer");
  });

  test("an ordinary dispatch logs message delivery", async () => {
    const { deps } = harness();
    await route("x", deps);
    expect(logOf()[0]!.delivery).toBe("message");
  });
});

describe("route — clarify", () => {
  test("speaks the question and touches nothing", async () => {
    const { deps, spoken, messages, created } = harness({
      modelCall: modelReturning(
        JSON.stringify({ action: "clarify", question: "Melyik projektről van szó?" }),
      ),
    });
    const result = await route("do the thing", deps);

    expect(spoken).toEqual(["Melyik projektről van szó?"]);
    expect(messages).toEqual([]);
    expect(created).toEqual([]);
    expect(result.executed).toBe(false);
    expect(result.fallback).toBe(false);
    expect(logOf()[0]!.executed).toBe(false);
  });
});

describe("route — the deterministic fallback", () => {
  const expectFallback = async (deps: RouteDeps, spoken: string[], reasonFragment: string) => {
    const result = await route("do the thing", deps);
    expect(result.fallback).toBe(true);
    expect(result.decision).toEqual({
      action: "clarify",
      question: DEFAULT_CONFIG.clarify_fallback_text,
    });
    expect(spoken).toEqual([DEFAULT_CONFIG.clarify_fallback_text]);
    expect(result.executed).toBe(false);
    const [entry] = logOf();
    expect(entry!.fallback).toBe(true);
    expect(entry!.fallback_reason).toContain(reasonFragment);
    return result;
  };

  test("model output that is not JSON", async () => {
    const { deps, spoken } = harness({ modelCall: modelReturning("I am not sure, honestly.") });
    await expectFallback(deps, spoken, "no JSON");
  });

  test("JSON that fails the C5 schema", async () => {
    const { deps, spoken } = harness({
      modelCall: modelReturning(JSON.stringify({ action: "continue", request: "r", ack: "a" })),
    });
    await expectFallback(deps, spoken, "schema");
  });

  test("a hallucinated session id", async () => {
    const { deps, spoken, messages } = harness({
      modelCall: modelReturning(
        JSON.stringify({ action: "continue", session_id: "conv_ghost", request: "r", ack: "a" }),
      ),
    });
    await expectFallback(deps, spoken, "conv_ghost");
    expect(messages).toEqual([]); // caught before any side effect
  });

  test("a path that does not exist", async () => {
    const { deps, spoken, created } = harness({
      modelCall: modelReturning(
        JSON.stringify({ action: "new", cwd: join(home, "no-such-dir"), request: "r", ack: "a" }),
      ),
    });
    await expectFallback(deps, spoken, "not an existing directory");
    expect(created).toEqual([]);
  });

  test("a model call that throws", async () => {
    const { deps, spoken } = harness({
      modelCall: async () => {
        throw new Error("claude -p exited 1");
      },
    });
    const result = await expectFallback(deps, spoken, "model call failed");
    expect(result.latency_ms).toBe(0);
  });

  test("a dispatch that fails after a sound decision", async () => {
    const { deps, spoken } = harness({
      client: {
        listSessions: async () => [session({ id: "s1" })],
        postMessage: async () => {
          throw new Error("502 from the runner");
        },
        createSession: async () => ({ id: "conv_fresh" }),
        sessionItems: async () => [],
        interrupt: async () => {},
        deleteSession: async () => {},
        compactSession: async () => {},
        answerQuestion: async () => {},
        sessionState: async () => ({
        status: "idle" as const,
        pending_inputs: [],
        runner_online: true,
        terminal_launch_args: BYPASS_ARGS,
        pending_question: null,
      }),
      },
    });
    await expectFallback(deps, spoken, "dispatch failed");
  });

  test("a ledger lookup, which has no mechanism yet", async () => {
    const { deps, spoken } = harness({
      modelCall: modelReturning(JSON.stringify({ action: "lookup_ledger", query: "subtitle" })),
    });
    await expectFallback(deps, spoken, "ledger lookup");
  });

  test("the fallback never crashes and never guesses — exit is normal, pool untouched", async () => {
    const { deps, messages, created } = harness({ modelCall: modelReturning("nonsense") });
    await route("do the thing", deps);
    expect(messages).toEqual([]);
    expect(created).toEqual([]);
  });
});

describe("route — hard failures stay hard", () => {
  test("an unreachable pool is a RouteError, not a spoken shrug", async () => {
    const { deps, spoken } = harness({
      client: {
        listSessions: async () => {
          throw new Error("ECONNREFUSED");
        },
        postMessage: async () => ({ pendingId: null }),
        createSession: async () => ({ id: "x" }),
        sessionItems: async () => [],
        interrupt: async () => {},
        deleteSession: async () => {},
        compactSession: async () => {},
        answerQuestion: async () => {},
        sessionState: async () => ({
        status: "idle" as const,
        pending_inputs: [],
        runner_online: true,
        terminal_launch_args: BYPASS_ARGS,
        pending_question: null,
      }),
      },
    });
    await expect(route("do the thing", deps)).rejects.toThrow(RouteError);
    expect(spoken).toEqual([]);
    expect(logOf()).toEqual([]);
  });
});

describe("route — dry run", () => {
  test("decides and logs, but touches neither the pool nor the speakers", async () => {
    const { deps, spoken, messages } = harness({ dryRun: true });
    const result = await route("and the other one too", deps);

    expect(result.decision.action).toBe("continue");
    expect(result.spoken).toBe("Passing it on.");
    expect(messages).toEqual([]);
    expect(spoken).toEqual([]);
    expect(logOf()).toHaveLength(1);
    expect(logOf()[0]!.executed).toBe(false);
  });
});

describe("route — serialisation", () => {
  test("the route lock is taken and released", async () => {
    const lockDir = join(home, "state", "route.lock");
    let ticketsDuringCall = 0;
    const { deps } = harness({
      modelCall: async () => {
        ticketsDuringCall = readdirSync(lockDir).filter((n) => n.endsWith(".ticket")).length;
        return { raw: JSON.stringify({ action: "clarify", question: "which?" }), latencyMs: 1 };
      },
    });

    await route("x", deps);
    expect(ticketsDuringCall).toBe(1);
    expect(readdirSync(lockDir)).toHaveLength(0);
  });

  test("two utterances run one after the other, never interleaved", async () => {
    const order: string[] = [];
    const makeDeps = (label: string) =>
      harness({
        modelCall: async () => {
          order.push(`in ${label}`);
          await new Promise((resolve) => setTimeout(resolve, 40));
          order.push(`out ${label}`);
          return { raw: JSON.stringify({ action: "clarify", question: "q" }), latencyMs: 1 };
        },
      }).deps;

    await Promise.all([route("first", makeDeps("A")), route("second", makeDeps("B"))]);

    expect(order).toHaveLength(4);
    expect(order[1]).toBe(`out ${order[0]!.slice(3)}`);
    expect(order[3]).toBe(`out ${order[2]!.slice(3)}`);
  });
});

describe("route — the spoken ledger feeds the context", () => {
  test("a session's last spoken line reaches the prompt", async () => {
    mkdirSync(join(home, "spoken"), { recursive: true });
    writeFileSync(
      join(home, "spoken", "2026-08-15.jsonl"),
      `${JSON.stringify({
        ts: "2026-08-15T11:56:00.000Z",
        session_id: "s1",
        text: "The subtitles are done.",
        voice: "Samantha",
        engine: "say",
      })}\n`,
      "utf8",
    );

    let seenPrompt = "";
    const { deps } = harness({
      modelCall: async (request) => {
        seenPrompt = request.user;
        return { raw: JSON.stringify({ action: "clarify", question: "q" }), latencyMs: 1 };
      },
    });
    await route("and the other one too", deps);

    expect(seenPrompt).toContain("The subtitles are done.");
    expect(seenPrompt).toContain("MOST RECENT INTERACTION: session s1");
  });
});

describe("route — under a barge-in", () => {
  const cutAt = (minutes: number) =>
    new Date(NOW.getTime() - minutes * 60_000).toISOString();

  function recordCut(overrides: Partial<InterruptionRecord> = {}): void {
    appendInterruption(home, {
      ts: cutAt(1),
      session_id: "s1",
      answer_id: "a-1",
      interrupted_text: "The half that was never heard.",
      unplayed_texts: [],
      ...overrides,
    });
  }

  test("a continue to the interrupted session carries the note, after the metadata block", async () => {
    recordCut();
    const { deps, messages } = harness();

    await route("and the other one too", deps);

    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toBe(
      `${metadataBlock("s1", DEFAULT_CONFIG.owner_name)}\n\n${interruptionNote("The half that was never heard.")}\n\ndo it`,
    );
  });

  test("a continue elsewhere carries no note — only the cut session is told it was cut", async () => {
    recordCut({ session_id: "s2" });
    const base = harness();
    const { deps, messages } = harness({
      client: {
        ...base.deps.client,
        postMessage: base.deps.client.postMessage,
        listSessions: async () => [session({ id: "s1" }), session({ id: "s2" })],
      },
    });

    await route("something else entirely", deps);

    // The dispatch went to s1 while s2 was the cut session: no note anywhere.
    expect(base.messages[0]!.text).toBe(`${metadataBlock("s1", DEFAULT_CONFIG.owner_name)}\n\ndo it`);
    expect(messages).toEqual([]);
  });

  test("the decision log records the barge-in the router saw, without the payload", async () => {
    recordCut();
    const { deps } = harness();

    await route("and the other one too", deps);

    const entry = readDecisionEntries(deps.paths.decisionLog, { limit: 1 })[0]!;
    expect(entry.interruption).toEqual({
      ts: cutAt(1),
      session_id: "s1",
      answer_id: "a-1",
      interrupted_text: "The half that was never heard.",
    });
  });

  test("a stale barge-in reaches neither the message nor the log", async () => {
    recordCut({ ts: cutAt(120) });
    const { deps, messages } = harness();

    await route("and the other one too", deps);

    expect(messages[0]!.text).toBe(`${metadataBlock("s1", DEFAULT_CONFIG.owner_name)}\n\ndo it`);
    expect(readDecisionEntries(deps.paths.decisionLog, { limit: 1 })[0]!.interruption).toBeUndefined();
  });

  test("no barge-in at all leaves the routed message exactly as it was", async () => {
    const { deps, messages } = harness();
    await route("do it", deps);
    expect(messages[0]!.text).toBe(`${metadataBlock("s1", DEFAULT_CONFIG.owner_name)}\n\ndo it`);
  });
});

describe("route — the quiet window ends with the ack (C7c)", () => {
  const pause = () => writePauseMarker(home, NOW);

  test("the marker is still standing while the ack is spoken, and gone after", async () => {
    pause();
    let stoodDuringAck = false;
    const { deps } = harness({
      speak: async () => {
        stoodDuringAck = existsSync(pauseMarkerPath(home));
      },
    });

    await route("and the other one too", deps);

    // The ack speaks through its own pause (exempt) and then lifts it.
    expect(stoodDuringAck).toBe(true);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });

  test("an ack that could not be spoken still lifts the pause — silence must not mute the queue", async () => {
    pause();
    const { deps } = harness({
      speak: async () => {
        throw new Error("no speakers");
      },
      warn: () => {},
    });

    await route("and the other one too", deps);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });

  test("a fallback lifts it too — the roundtrip is over either way", async () => {
    pause();
    const { deps } = harness({ modelCall: async () => ({ raw: "not json", latencyMs: 1 }) });

    await route("do the thing", deps);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });

  test("a dry run lifts it as well: nothing was dispatched, but the window is over", async () => {
    pause();
    const { deps } = harness({ dryRun: true });

    await route("and the other one too", deps);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });

  test("a route with no pause standing is untroubled by its absence", async () => {
    const { deps } = harness();
    await route("and the other one too", deps);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });
});

describe("the permission guard — a continue must not land on a session that would stop to ask", () => {
  /**
   * The incident this guards against, measured 2026-08-31: a web-UI-born session
   * (terminal_launch_args null) was routed into by voice, cold-resumed in default mode,
   * and parked on a permission prompt nobody was watching for.
   */
  const continueDecision = (extra: object = {}) =>
    modelReturning(
      JSON.stringify({
        action: "continue",
        session_id: "s1",
        request: "run the inbox triage",
        ack: "Sent to the inbox session.",
        ...extra,
      }),
    );

  function guardHarness(options: {
    launchArgs: string[] | null | "throws";
    requestKind?: "invocation" | "follow-up";
    workspace?: string;
  }) {
    const base = harness();
    const sessions = [session({ id: "s1", workspace: options.workspace ?? workspace })];
    return {
      ...base,
      deps: {
        ...base.deps,
        client: {
          ...base.deps.client,
          listSessions: async () => sessions,
          sessionState: async () => {
            if (options.launchArgs === "throws") throw new Error("snapshot unavailable");
            return {
              status: "idle" as const,
              pending_inputs: [],
              runner_online: true,
              terminal_launch_args: options.launchArgs,
              pending_question: null,
            };
          },
        },
        modelCall: continueDecision(
          options.requestKind === undefined ? {} : { request_kind: options.requestKind },
        ),
      },
    };
  }

  test("an invocation is diverted to a fresh session in the same workspace, and the ack says why", async () => {
    const h = guardHarness({ launchArgs: null, requestKind: "invocation" });
    const result = await route("run the inbox triage", h.deps);

    expect(h.created).toHaveLength(1);
    expect(h.created[0]!.workspace).toBe(workspace);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]!.id).toBe("conv_fresh");
    expect(result.executed).toBe(true);
    expect(result.spoken).toContain(DEFAULT_CONFIG.permission_diverted_text);

    const entry = logOf().at(-1)!;
    expect(entry.permission_guard).toEqual({ session_id: "s1", outcome: "diverted-to-new" });
    expect(entry.target_session_id).toBe("conv_fresh");
  });

  test("a follow-up is parked: nothing is sent, the warning is the whole answer", async () => {
    const h = guardHarness({ launchArgs: null, requestKind: "follow-up" });
    const result = await route("and add the summary too", h.deps);

    expect(h.messages).toHaveLength(0);
    expect(h.created).toHaveLength(0);
    expect(result.executed).toBe(false);
    expect(result.spoken).toBe(DEFAULT_CONFIG.permission_parked_text);

    const entry = logOf().at(-1)!;
    expect(entry.permission_guard).toEqual({ session_id: "s1", outcome: "parked" });
    expect(entry.executed).toBe(false);
  });

  test("an invocation whose workspace is outside the offered placements parks too — the guard never widens the bound", async () => {
    const h = guardHarness({
      launchArgs: null,
      requestKind: "invocation",
      workspace: "/opt/elsewhere",
    });
    const result = await route("run the inbox triage", h.deps);

    expect(h.messages).toHaveLength(0);
    expect(h.created).toHaveLength(0);
    expect(result.spoken).toBe(DEFAULT_CONFIG.permission_parked_text);
  });

  test("a bypass-born session is untouched — the everyday case stays invisible", async () => {
    const h = guardHarness({
      launchArgs: ["--permission-mode", "bypassPermissions"],
      requestKind: "invocation",
    });
    await route("run the inbox triage", h.deps);

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]!.id).toBe("s1");
    expect(h.created).toHaveLength(0);
    expect(logOf().at(-1)!.permission_guard).toBeUndefined();
  });

  test("an unreadable snapshot dispatches as decided: the guard acts on a measurement, never on its absence", async () => {
    const h = guardHarness({ launchArgs: "throws", requestKind: "invocation" });
    await route("run the inbox triage", h.deps);

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]!.id).toBe("s1");
    expect(logOf().at(-1)!.permission_guard).toBeUndefined();
  });

  /**
   * A park's entry says `clarify` and has lost the `request_kind` the branch turned on, so
   * without this the log cannot answer "why parked rather than diverted" — the question the
   * 2026-08-31 log could only answer by re-querying the pool for a workspace.
   */
  test("the log keeps what the model routed, when a rewrite replaced it", async () => {
    const h = guardHarness({ launchArgs: null, requestKind: "follow-up" });
    await route("and add the summary too", h.deps);

    const entry = logOf().at(-1)!;
    expect(entry.decision?.action).toBe("clarify");
    expect(entry.decision_as_routed).toMatchObject({
      action: "continue",
      session_id: "s1",
      request_kind: "follow-up",
    });
  });

  test("an untouched decision keeps no second copy of itself", async () => {
    const { deps } = harness();
    await route("and the other one too", deps);
    expect(logOf().at(-1)!.decision_as_routed).toBeUndefined();
  });
});

describe("answering a request the guard parked", () => {
  const PARK_TS = "2026-08-15T11:57:00.000Z";

  function seedPark(overrides: Record<string, unknown> = {}) {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(
      pathsFor(home).decisionLog,
      `${JSON.stringify({
        ts: PARK_TS,
        utterance: "run the inbox triage, only the rules and the daily brief",
        context_digest: "1 candidates",
        decision: { action: "clarify", question: "That one waits for approvals." },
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
      })}\n`,
      "utf8",
    );
  }

  test("the held request reaches the prompt, so a fragment has something to answer", async () => {
    seedPark();
    let seenPrompt = "";
    const { deps } = harness({
      modelCall: async (request) => {
        seenPrompt = request.user;
        return { raw: JSON.stringify({ action: "clarify", question: "q" }), latencyMs: 1 };
      },
    });
    await route("start it in a new session", deps);

    expect(seenPrompt).toContain("PARKED REQUEST");
    expect(seenPrompt).toContain("Run the inbox triage, only the rules and the daily brief");
  });

  test("a decision that says it answered the park is logged against that park's timestamp", async () => {
    seedPark();
    const { deps } = harness({
      modelCall: modelReturning(
        JSON.stringify({
          action: "new",
          cwd: workspace,
          request: "Run the inbox triage, only the rules and the daily brief",
          ack: "New session: project.",
          resolves_park: true,
        }),
      ),
    });
    await route("start it in a new session", deps);
    expect(logOf().at(-1)!.resolves_park).toBe(PARK_TS);
  });

  test("a park that was answered is not offered a second time", async () => {
    seedPark();
    const { deps } = harness({
      modelCall: modelReturning(
        JSON.stringify({
          action: "new",
          cwd: workspace,
          request: "Run the inbox triage",
          ack: "New session: project.",
          resolves_park: true,
        }),
      ),
    });
    await route("start it in a new session", deps);

    let seenPrompt = "";
    const second = harness({
      modelCall: async (request) => {
        seenPrompt = request.user;
        return { raw: JSON.stringify({ action: "clarify", question: "q" }), latencyMs: 1 };
      },
    });
    await route("something else entirely", second.deps);
    expect(seenPrompt).not.toContain("PARKED REQUEST");
  });

  test("claiming to answer a park nobody is holding records nothing", async () => {
    const { deps } = harness({
      modelCall: modelReturning(
        JSON.stringify({
          action: "new",
          cwd: workspace,
          request: "r",
          ack: "New session: project.",
          resolves_park: true,
        }),
      ),
    });
    await route("do the thing", deps);
    expect(logOf().at(-1)!.resolves_park).toBeUndefined();
  });
});

describe("the quick path — answered directly, before the router", () => {
  const FACTUAL: QuickScores = {
    continues_listed: 0.1,
    depends_on_prior: 0.1,
    needs_capability: 0.1,
    about_own_setup: 0.1,
    is_work_instruction: 0.1,
    is_social_act: 0.0,
    wants_long_answer: 0.1,
    general_knowledge_answerable: 0.9,
  };
  const passing: JevResult = { ok: true, scores: FACTUAL, usage: null, latency_ms: 190 };
  const answering = (raw: string): ModelCall => async () => ({ raw, latencyMs: 2100 });
  const unusedRouter: ModelCall = async () => {
    throw new Error("the router model must not be asked");
  };

  test("an open gate answers: spoken behind the prefix, logged sessionless, nothing dispatched", async () => {
    const { deps, spoken, messages, created } = harness({
      modelCall: unusedRouter,
      quick: { askJev: async () => passing, answerCall: answering("Paris is the capital of France.") },
    });
    const result = await route("what is the capital of France", deps);

    expect(result.decision).toEqual({
      action: "answer",
      answer: "Paris is the capital of France.",
      spoken: "Quick answer: Paris is the capital of France.",
    });
    expect(result.spoken).toBe("Quick answer: Paris is the capital of France.");
    expect(spoken).toEqual(["Quick answer: Paris is the capital of France."]);
    expect(messages).toEqual([]);
    expect(created).toEqual([]);
    expect(result.executed).toBe(false);
    expect(result.target_session_id).toBeNull();
    expect(result.quick).toEqual({ via: "jev", scores: FACTUAL, model: JEV_MODEL, latency_ms: 190 });

    // The entry passes the C8 schema on the way back in, so it is a well-formed answer.
    const entry = logOf().at(-1)!;
    expect(entry.decision?.action).toBe("answer");
    expect(entry.executed).toBe(false);
    expect(entry.target_session_id).toBeNull();
    expect(entry.model).toBe(DEFAULT_CONFIG.quick_answer_model);
    expect(entry.latency_ms).toBe(2100);
    expect(entry.quick).toEqual(result.quick!);
  });

  test("the keyword skips the classifier and hands the answerer the remainder only", async () => {
    let asked = 0;
    let question = "";
    const { deps, spoken } = harness({
      modelCall: unusedRouter,
      quick: {
        askJev: async () => {
          asked += 1;
          return passing;
        },
        answerCall: async (request) => {
          question = request.user;
          return { raw: "A Kuramoto-modell csatolt oszcillátorok szinkronizációját írja le.", latencyMs: 1 };
        },
      },
    });
    const result = await route("Gyors válasz. Mi a Kuramoto-modell?", deps);

    expect(asked).toBe(0);
    expect(question).toBe("Mi a Kuramoto-modell?");
    expect(spoken).toEqual(["Gyors válasz: A Kuramoto-modell csatolt oszcillátorok szinkronizációját írja le."]);
    expect(result.quick).toEqual({ via: "keyword" });
    expect(logOf().at(-1)!.utterance).toBe("Gyors válasz. Mi a Kuramoto-modell?");
  });

  test("the answerer's ROUTE goes on to the router, and the routed entry says why", async () => {
    const { deps, messages } = harness({
      quick: { askJev: async () => passing, answerCall: answering("ROUTE") },
    });
    const result = await route("what is on my calendar", deps);

    expect(result.decision.action).toBe("continue");
    expect(messages.map((message) => message.id)).toEqual(["s1"]);
    const quick: QuickLog = {
      via: "jev",
      scores: FACTUAL,
      model: JEV_MODEL,
      latency_ms: 190,
      outcome: "routed",
      reason: "answerer said ROUTE",
    };
    expect(result.quick).toEqual(quick);
    expect(logOf().at(-1)!.quick).toEqual(quick);
  });

  test("a closed gate routes without asking the answerer", async () => {
    let answered = 0;
    const { deps } = harness({
      quick: {
        askJev: async () => ({ ...passing, scores: { ...FACTUAL, continues_listed: 0.9 } }),
        answerCall: async () => {
          answered += 1;
          return { raw: "x", latencyMs: 1 };
        },
      },
    });
    const result = await route("and the next one", deps);
    expect(answered).toBe(0);
    expect(result.decision.action).toBe("continue");
    expect(result.quick).toMatchObject({ via: "jev", outcome: "routed", reason: "gate closed" });
  });

  test("a code-gate skip asks nothing and records nothing", async () => {
    let asked = 0;
    const { deps } = harness({
      // A clipboard capture arriving with the utterance: the answerer would not see the image.
      imageChangeCount: 42,
      assertImageAvailable: () => {},
      quick: {
        askJev: async () => {
          asked += 1;
          return passing;
        },
        answerCall: answering("x"),
      },
    });
    const result = await route("what is the capital of France", deps);
    expect(asked).toBe(0);
    expect(result.quick).toBeUndefined();
    expect(logOf().at(-1)!.quick).toBeUndefined();
  });

  /**
   * A short push-to-talk tap means "stop talking"; the next sentence is as often unrelated as
   * about the answer cut off. So the classifier is asked, and its own vetoes decide.
   */
  test("a fresh barge-in does not skip: the classifier decides, and the answer keeps the cut", async () => {
    appendInterruption(home, {
      ts: new Date(NOW.getTime() - 30_000).toISOString(),
      session_id: "s1",
      answer_id: null,
      interrupted_text: "The subtitles are done, and",
      unplayed_texts: [],
    });
    let asked = 0;
    const { deps, messages } = harness({
      modelCall: unusedRouter,
      quick: {
        askJev: async () => {
          asked += 1;
          return passing;
        },
        answerCall: answering("Paris is the capital of France."),
      },
    });
    const result = await route("what is the capital of France", deps);
    expect(asked).toBe(1);
    expect(result.decision.action).toBe("answer");
    expect(messages).toEqual([]);
    expect(logOf().at(-1)!.interruption?.interrupted_text).toBe("The subtitles are done, and");
  });

  test("a fresh barge-in with a reacting utterance: the vetoes close the gate and it routes", async () => {
    appendInterruption(home, {
      ts: new Date(NOW.getTime() - 30_000).toISOString(),
      session_id: "s1",
      answer_id: null,
      interrupted_text: "The subtitles are done, and",
      unplayed_texts: [],
    });
    const { deps, messages } = harness({
      quick: {
        askJev: async () => ({ ...passing, scores: { ...FACTUAL, depends_on_prior: 0.9 } }),
        answerCall: answering("x"),
      },
    });
    const result = await route("no wait, which subtitles?", deps);
    expect(messages.map((message) => message.id)).toEqual(["s1"]);
    expect(result.quick).toMatchObject({ via: "jev", outcome: "routed", reason: "gate closed" });
  });

  test("without quick deps the router runs exactly as before", async () => {
    const { deps } = harness();
    const result = await route("what is the capital of France", deps);
    expect(result.decision.action).toBe("continue");
    expect(result.quick).toBeUndefined();
  });

  test("a dry run asks and logs the answer but speaks nothing", async () => {
    const { deps, spoken } = harness({
      dryRun: true,
      modelCall: unusedRouter,
      quick: { askJev: async () => passing, answerCall: answering("Paris.") },
    });
    const result = await route("what is the capital of France", deps);
    expect(result.decision.action).toBe("answer");
    expect(result.spoken).toBe("Quick answer: Paris.");
    expect(spoken).toEqual([]);
    expect(logOf().at(-1)!.decision?.action).toBe("answer");
  });

  test("the answer lifts the quiet window, like an ack", async () => {
    writePauseMarker(home, NOW);
    const { deps } = harness({
      modelCall: unusedRouter,
      quick: { askJev: async () => passing, answerCall: answering("Paris.") },
    });
    await route("what is the capital of France", deps);
    expect(existsSync(pauseMarkerPath(home))).toBe(false);
  });

  test("an answer that could not be spoken is still logged and returned", async () => {
    const warnings: string[] = [];
    const { deps } = harness({
      modelCall: unusedRouter,
      speak: async () => {
        throw new Error("no audio device");
      },
      warn: (message) => void warnings.push(message),
      quick: { askJev: async () => passing, answerCall: answering("Paris.") },
    });
    const result = await route("what is the capital of France", deps);
    expect(result.decision.action).toBe("answer");
    expect(logOf().at(-1)!.decision?.action).toBe("answer");
    expect(warnings.join("\n")).toContain("no audio device");
  });

  /** "Never crash into silence": a quick path that blows up is a reason, and the router runs. */
  test("a quick path that throws anywhere still routes", async () => {
    const { deps, messages } = harness({
      quick: {
        askJev: async () => {
          throw new Error("jev exploded");
        },
        answerCall: async () => {
          throw new Error("answerer exploded");
        },
      },
    });
    const result = await route("what is the capital of France", deps);
    expect(messages.map((message) => message.id)).toEqual(["s1"]);
    expect(result.quick).toMatchObject({ via: "jev", outcome: "routed" });
    expect(result.quick?.reason).toContain("jev exploded");

    const keyworded = harness({
      quick: {
        askJev: async () => passing,
        answerCall: async () => {
          throw new Error("answerer exploded");
        },
      },
    });
    const routed = await route("quick answer: what is the capital of France", keyworded.deps);
    expect(routed.decision.action).toBe("continue");
    expect(routed.quick).toEqual({ via: "keyword", outcome: "routed", reason: "answerer failed: answerer exploded" });
  });

  test("the classifier is shown the logs the router read, not only the context", async () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(
      pathsFor(home).decisionLog,
      `${JSON.stringify({
        ts: "2026-08-15T11:00:00.000Z",
        utterance: "uh fix the uh subtitles",
        context_digest: "1 candidates",
        decision: { action: "continue", session_id: "s1", request: "Fix the subtitles", ack: "Sent." },
        latency_ms: 900,
        model: "claude-opus-5",
        target_session_id: "s1",
        executed: true,
        reachback: false,
        peeked: false,
        fallback: false,
      })}\n`,
      "utf8",
    );
    let state = null as JevState | null;
    const { deps } = harness({
      modelCall: unusedRouter,
      quick: {
        askJev: async (seen) => {
          state = seen;
          return passing;
        },
        answerCall: answering("Paris."),
      },
    });
    await route("what is the capital of France", deps);
    expect(state?.candidates[0]?.recent_requests).toEqual(["Fix the subtitles"]);
  });
});
