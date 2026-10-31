import { describe, expect, test } from "bun:test";
import {
  jevGate,
  jevState,
  quickLogFor,
  quickVerdict,
} from "../../../src/router/quick/gate.ts";
import type { JevResult, JevState } from "../../../src/router/quick/jev.ts";
import type { CandidateSession, RoutingContext } from "../../../src/router/context.ts";
import type { Exchange } from "../../../src/router/exchanges.ts";
import {
  JEV_MODEL,
  QUICK_BRANCH_A_VETOES,
  QUICK_BRANCH_B_VETOES,
  QuickLogSchema,
  type QuickScores,
} from "../../../src/contracts/quick-answer.ts";

const NOW = new Date("2026-10-31T10:00:00.000Z");

/** A clean factual question: every veto low, answerable high, nothing social. */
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

/**
 * A greeting to someone present: it reads as an instruction about the speaker's own world,
 * and that is exactly what branch B is allowed to ignore.
 */
const SOCIAL: QuickScores = {
  ...FACTUAL,
  about_own_setup: 0.9,
  is_work_instruction: 0.9,
  is_social_act: 0.9,
  general_knowledge_answerable: 0.2,
};

const candidate = (overrides: Partial<CandidateSession> = {}): CandidateSession => ({
  id: "0123456789abcdef",
  title: "subtitle pipeline",
  workspace: "/Users/sam/dev/pipeline",
  status: "idle",
  minutes_since_active: 4,
  spoken_tail: ["The subtitles are done."],
  fill: null,
  ...overrides,
});

const exchange = (overrides: Partial<Exchange> = {}): Exchange => ({
  id: "x1",
  ts: "2026-10-31T09:50:00.000Z",
  minutes_ago: 10,
  utterance: "fix the subtitle timing",
  action: "continue",
  target_session_id: "0123456789abcdef",
  reply: "Fixed.",
  ...overrides,
});

const context = (overrides: Partial<RoutingContext> = {}): RoutingContext => ({
  candidates: [candidate()],
  ledger_matches: [],
  ledger_miss: null,
  peeks: [],
  recent_exchanges: [],
  most_recent: null,
  parked: null,
  pending_visual: null,
  interruption: null,
  projects_root: "/Users/sam/dev",
  project_dirs: [
    { name: "pipeline", quiet_days: 0, description: "Video subtitle pipeline", recent_requests: ["fix the subtitle timing"] },
    { name: "notes", quiet_days: null, description: null, recent_requests: [] },
  ],
  home_dir: "/Users/sam/bob",
  session_models: ["claude-opus-5"],
  session_model: "claude-opus-5",
  followup_window_min: 30,
  candidate_window_days: 14,
  digest: "1 candidates; no recent interaction",
  ...overrides,
});

describe("quickVerdict — branch A, a factual question", () => {
  test("opens on a high answerable score with every veto low", () => {
    expect(quickVerdict(FACTUAL)).toEqual({ open: true, branch: "answerable" });
  });

  test("the thresholds are inclusive: answerable at 0.6 and vetoes at 0.5 still open", () => {
    const edge = Object.fromEntries(
      Object.entries(FACTUAL).map(([key, value]) => [key, key === "general_knowledge_answerable" ? 0.6 : key === "is_social_act" ? value : 0.5]),
    ) as QuickScores;
    expect(quickVerdict(edge)).toEqual({ open: true, branch: "answerable" });
  });

  test("closes just under the answerable threshold", () => {
    expect(quickVerdict({ ...FACTUAL, general_knowledge_answerable: 0.59 })).toEqual({ open: false });
  });

  for (const veto of QUICK_BRANCH_A_VETOES) {
    test(`${veto} just over the veto ceiling closes it`, () => {
      expect(quickVerdict({ ...FACTUAL, [veto]: 0.51 })).toEqual({ open: false });
    });
  }
});

describe("quickVerdict — branch B, a social act", () => {
  test("opens on a high social score even when it reads as own-setup work", () => {
    expect(quickVerdict(SOCIAL)).toEqual({ open: true, branch: "social" });
  });

  test("needs 0.8, a higher bar than branch A's 0.6", () => {
    expect(quickVerdict({ ...SOCIAL, is_social_act: 0.8 })).toEqual({ open: true, branch: "social" });
    expect(quickVerdict({ ...SOCIAL, is_social_act: 0.79 })).toEqual({ open: false });
  });

  for (const veto of QUICK_BRANCH_B_VETOES) {
    test(`${veto} just over the veto ceiling closes it`, () => {
      expect(quickVerdict({ ...SOCIAL, [veto]: 0.51 })).toEqual({ open: false });
    });
  }

  test("a sentence that is both answerable and social reports branch A", () => {
    expect(quickVerdict({ ...FACTUAL, is_social_act: 0.9 })).toEqual({ open: true, branch: "answerable" });
  });
});

describe("jevState — the router's own context, in the shape the replay measured", () => {
  test("carries the utterance and the time it was spoken", () => {
    const state = jevState(context(), "what is the capital of France", NOW);
    expect(state.utterance).toBe("what is the capital of France");
    expect(state.now).toBe("2026-10-31T10:00:00.000Z");
  });

  test("a candidate is its id prefix, title, workspace, idle minutes, requests and spoken tail", () => {
    const state = jevState(
      context({ recent_exchanges: [exchange({ utterance: "fix the subtitle timing" })] }),
      "u",
      NOW,
    );
    expect(state.candidates).toEqual([
      {
        id: "01234567",
        title: "subtitle pipeline",
        workspace: "/Users/sam/dev/pipeline",
        minutes_ago: 4,
        recent_requests: ["fix the subtitle timing"],
        spoken_tail: ["The subtitles are done."],
      },
    ]);
  });

  test("a candidate's requests are its last two exchanges, oldest first", () => {
    const state = jevState(
      context({
        recent_exchanges: [
          exchange({ id: "x1", utterance: "first" }),
          exchange({ id: "x2", utterance: "elsewhere", target_session_id: "ffffffffffff" }),
          exchange({ id: "x3", utterance: "second" }),
          exchange({ id: "x4", utterance: "third" }),
        ],
      }),
      "u",
      NOW,
    );
    expect(state.candidates[0]!.recent_requests).toEqual(["second", "third"]);
  });

  test("truncates the way the replay did: requests at 70, spoken lines at 110", () => {
    const state = jevState(
      context({
        candidates: [candidate({ spoken_tail: ["s".repeat(200)] })],
        recent_exchanges: [exchange({ utterance: "r".repeat(100) })],
      }),
      "u",
      NOW,
    );
    expect(state.candidates[0]!.recent_requests[0]).toBe(`${"r".repeat(70)}…`);
    expect(state.candidates[0]!.spoken_tail[0]).toBe(`${"s".repeat(110)}…`);
  });

  test("offers at most ten candidates, most recent first", () => {
    const many = Array.from({ length: 14 }, (_, i) => candidate({ id: `session-${String(i).padStart(2, "0")}`, minutes_since_active: i }));
    const state = jevState(context({ candidates: many }), "u", NOW);
    expect(state.candidates.map((c) => c.id)).toEqual(many.slice(0, 10).map((c) => c.id.slice(0, 8)));
  });

  test("a project shows its description and requests only when it has them", () => {
    const state = jevState(context(), "u", NOW);
    expect(state.projects).toEqual([
      { name: "pipeline", description: "Video subtitle pipeline", recent_requests: ["fix the subtitle timing"] },
      { name: "notes" },
    ]);
  });

  /**
   * A clarify shown as history makes a repeated question read as a continuation of itself:
   * measured 0.59 → 0.07 on `continues_listed` for a repeated question once it was hidden.
   */
  test("clarify exchanges are hidden; the rest keep their ids and a target prefix", () => {
    const state = jevState(
      context({
        recent_exchanges: [
          exchange({ id: "x1", action: "clarify", target_session_id: null, reply: "Which one?" }),
          exchange({ id: "x2", utterance: "start a fresh one", action: "new", reply: null }),
          exchange({ id: "x3", utterance: "capital of France", action: "answer", target_session_id: null, reply: "Quick answer: Paris." }),
        ],
      }),
      "u",
      NOW,
    );
    expect(state.exchanges).toEqual([
      { id: "x2", minutes_ago: 10, utterance: "start a fresh one", action: "new", target: "01234567", reply: null },
      { id: "x3", minutes_ago: 10, utterance: "capital of France", action: "answer", target: null, reply: "Quick answer: Paris." },
    ]);
  });
});

describe("jevGate — the classifier's answer, or the reason there is none", () => {
  const ask = (result: JevResult) => async (_state: JevState) => result;

  test("an open verdict carries the scores and the latency", async () => {
    const result = await jevGate({
      context: context(),
      utterance: "capital of France",
      now: NOW,
      ask: ask({ ok: true, scores: FACTUAL, usage: null, latency_ms: 190 }),
    });
    expect(result).toEqual({ ok: true, verdict: { open: true, branch: "answerable" }, scores: FACTUAL, latency_ms: 190 });
  });

  test("the classifier is asked with the state built from the context", async () => {
    let seen = null as JevState | null;
    await jevGate({
      context: context(),
      utterance: "capital of France",
      now: NOW,
      ask: async (state) => {
        seen = state;
        return { ok: true, scores: FACTUAL, usage: null, latency_ms: 1 };
      },
    });
    expect(seen).toEqual(jevState(context(), "capital of France", NOW));
  });

  test("a classifier failure is a reason, not a verdict", async () => {
    const result = await jevGate({
      context: context(),
      utterance: "u",
      now: NOW,
      ask: ask({ ok: false, kind: "timeout", detail: "no answer within 1500 ms", latency_ms: 1500 }),
    });
    expect(result).toEqual({ ok: false, reason: "jev timeout: no answer within 1500 ms", latency_ms: 1500 });
  });

  test("a client that throws anyway cannot get past the gate", async () => {
    const result = await jevGate({
      context: context(),
      utterance: "u",
      now: NOW,
      ask: async () => {
        throw new Error("boom");
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("boom");
  });
});

describe("quickLogFor — what the decision log records about the Jev gate", () => {
  test("an open gate records the pass, ready for the answer entry", () => {
    const quick = quickLogFor({ ok: true, verdict: { open: true, branch: "social" }, scores: SOCIAL, latency_ms: 200 });
    expect(quick).toEqual({ via: "jev", scores: SOCIAL, model: JEV_MODEL, latency_ms: 200 });
    expect(QuickLogSchema.parse(quick)).toEqual(quick);
  });

  test("a closed gate records that the quick path routed, with the scores that closed it", () => {
    const quick = quickLogFor({ ok: true, verdict: { open: false }, scores: FACTUAL, latency_ms: 200 });
    expect(quick).toEqual({ via: "jev", scores: FACTUAL, model: JEV_MODEL, latency_ms: 200, outcome: "routed", reason: "gate closed" });
    expect(QuickLogSchema.parse(quick)).toEqual(quick);
  });

  test("a failed call records the reason and no scores", () => {
    const quick = quickLogFor({ ok: false, reason: "jev timeout: no answer within 1500 ms", latency_ms: 1500 });
    expect(quick).toEqual({
      via: "jev",
      model: JEV_MODEL,
      latency_ms: 1500,
      outcome: "routed",
      reason: "jev timeout: no answer within 1500 ms",
    });
    expect(QuickLogSchema.parse(quick)).toEqual(quick);
  });
});
