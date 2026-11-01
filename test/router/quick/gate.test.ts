import { describe, expect, test } from "bun:test";
import {
  codeGate,
  type CodeGateSkip,
  jevGate,
  jevState,
  quickLogFor,
  quickVerdict,
} from "../../../src/router/quick/gate.ts";
import type { JevResult, JevState } from "../../../src/router/quick/jev.ts";
import type { JevHistory } from "../../../src/router/quick/gate.ts";
import type { DecisionLogEntry } from "../../../src/contracts/decision.ts";
import type { SpokenLogEntry } from "../../../src/contracts/spoken-log.ts";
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

/** An executed dispatch to the fixture candidate, unless the row says otherwise. */
const dispatch = (options: {
  ts?: string;
  request: string;
  utterance?: string;
  target?: string;
  executed?: boolean;
}): DecisionLogEntry => {
  const target = options.target ?? "0123456789abcdef";
  const executed = options.executed ?? true;
  return {
    ts: options.ts ?? "2026-10-31T09:50:00.000Z",
    utterance: options.utterance ?? options.request,
    context_digest: "1 candidates",
    decision: { action: "continue", session_id: target, request: options.request, ack: "Sent." },
    latency_ms: 900,
    model: "claude-opus-5",
    target_session_id: executed ? target : null,
    executed,
    reachback: false,
    peeked: false,
    fallback: false,
  };
};

const said = (text: string, overrides: Partial<SpokenLogEntry> = {}): SpokenLogEntry => ({
  ts: "2026-10-31T09:55:00.000Z",
  session_id: "0123456789abcdef",
  text,
  voice: "Samantha",
  engine: "say",
  ...overrides,
});

const history = (overrides: Partial<JevHistory> = {}): JevHistory => ({ decisions: [], spoken: [], ...overrides });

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
    const state = jevState(context(), "what is the capital of France", NOW, history());
    expect(state.utterance).toBe("what is the capital of France");
    expect(state.now).toBe("2026-10-31T10:00:00.000Z");
  });

  test("a candidate is its id prefix, title, workspace, idle minutes, requests and spoken tail", () => {
    const state = jevState(
      context(),
      "u",
      NOW,
      history({
        decisions: [dispatch({ request: "Fix the subtitle timing" })],
        spoken: [said("The subtitles are done.")],
      }),
    );
    expect(state.candidates).toEqual([
      {
        id: "01234567",
        title: "subtitle pipeline",
        workspace: "/Users/sam/dev/pipeline",
        minutes_ago: 4,
        recent_requests: ["Fix the subtitle timing"],
        spoken_tail: ["The subtitles are done."],
      },
    ]);
  });

  /**
   * The measured state: the cleaned `request` of the session's last two executed dispatches
   * from the decision log, not the raw utterances of the six recent exchanges. A dispatch
   * that has dropped out of the exchanges window still counts.
   */
  test("a candidate's requests are the cleaned requests of its last two executed dispatches", () => {
    const state = jevState(
      context({ recent_exchanges: [exchange({ utterance: "uh fix the uh timing" })] }),
      "u",
      NOW,
      history({
        decisions: [
          dispatch({ ts: "2026-10-30T08:00:00.000Z", request: "first" }),
          dispatch({ ts: "2026-10-30T09:00:00.000Z", request: "elsewhere", target: "ffffffffffff" }),
          dispatch({ ts: "2026-10-31T08:00:00.000Z", request: "second" }),
          dispatch({ ts: "2026-10-31T09:00:00.000Z", request: "held back", executed: false }),
          dispatch({ ts: "2026-10-31T09:50:00.000Z", request: "third", utterance: "uh fix the uh timing" }),
        ],
      }),
    );
    expect(state.candidates[0]!.recent_requests).toEqual(["second", "third"]);
  });

  test("a dispatch outside the candidate window, or after the utterance, is not a recent request", () => {
    const state = jevState(
      context({ candidate_window_days: 14 }),
      "u",
      NOW,
      history({
        decisions: [
          dispatch({ ts: "2026-10-16T09:59:00.000Z", request: "fifteen days ago" }),
          dispatch({ ts: "2026-10-17T10:01:00.000Z", request: "inside the window" }),
          dispatch({ ts: "2026-10-31T10:00:01.000Z", request: "from the future" }),
        ],
      }),
    );
    expect(state.candidates[0]!.recent_requests).toEqual(["inside the window"]);
  });

  test("a candidate's spoken tail is that session's last two spoken lines, before the utterance", () => {
    const state = jevState(
      // The context's own tail is not what the measurement read; the spoken log is.
      context({ candidates: [candidate({ spoken_tail: ["context tail"] })] }),
      "u",
      NOW,
      history({
        spoken: [
          said("one", { ts: "2026-10-31T09:00:00.000Z" }),
          said("someone else", { ts: "2026-10-31T09:10:00.000Z", session_id: "ffffffffffff" }),
          said("an ack", { ts: "2026-10-31T09:15:00.000Z", session_id: null }),
          said("two", { ts: "2026-10-31T09:20:00.000Z" }),
          said("three", { ts: "2026-10-31T09:30:00.000Z" }),
          said("after the utterance", { ts: "2026-10-31T10:00:01.000Z" }),
        ],
      }),
    );
    expect(state.candidates[0]!.spoken_tail).toEqual(["two", "three"]);
  });

  test("a candidate with no dispatch and nothing spoken has empty lists", () => {
    const state = jevState(context(), "u", NOW, history());
    expect(state.candidates[0]!.recent_requests).toEqual([]);
    expect(state.candidates[0]!.spoken_tail).toEqual([]);
  });

  test("truncates the way the replay did: requests at 70, spoken lines at 110", () => {
    const state = jevState(
      context(),
      "u",
      NOW,
      history({ decisions: [dispatch({ request: "r".repeat(100) })], spoken: [said("s".repeat(200))] }),
    );
    expect(state.candidates[0]!.recent_requests[0]).toBe(`${"r".repeat(70)}…`);
    expect(state.candidates[0]!.spoken_tail[0]).toBe(`${"s".repeat(110)}…`);
  });

  test("offers at most ten candidates, most recent first", () => {
    const many = Array.from({ length: 14 }, (_, i) => candidate({ id: `session-${String(i).padStart(2, "0")}`, minutes_since_active: i }));
    const state = jevState(context({ candidates: many }), "u", NOW, history());
    expect(state.candidates.map((c) => c.id)).toEqual(many.slice(0, 10).map((c) => c.id.slice(0, 8)));
  });

  test("a project shows its description and requests only when it has them", () => {
    const state = jevState(context(), "u", NOW, history());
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
      history(),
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
      history: history(),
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
      history: history(),
      ask: async (state) => {
        seen = state;
        return { ok: true, scores: FACTUAL, usage: null, latency_ms: 1 };
      },
    });
    expect(seen).toEqual(jevState(context(), "capital of France", NOW, history()));
  });

  test("a classifier failure is a reason, not a verdict", async () => {
    const result = await jevGate({
      context: context(),
      utterance: "u",
      now: NOW,
      history: history(),
      ask: ask({ ok: false, kind: "timeout", detail: "no answer within 1500 ms", latency_ms: 1500 }),
    });
    expect(result).toEqual({ ok: false, reason: "jev timeout: no answer within 1500 ms", latency_ms: 1500 });
  });

  /**
   * The router waits on this call, so its budget is the gate's to hold, not the client's: a
   * client that never settles still costs at most the budget.
   */
  test("a classifier that never answers is cut off at the budget", async () => {
    const started = performance.now();
    const result = await jevGate({
      context: context(),
      utterance: "u",
      now: NOW,
      history: history(),
      budgetMs: 20,
      ask: () => new Promise(() => {}),
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("jev timeout: no answer within 20 ms");
  });

  test("a client that throws anyway cannot get past the gate", async () => {
    const result = await jevGate({
      context: context(),
      utterance: "u",
      now: NOW,
      history: history(),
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

describe("codeGate — the deterministic stage before any call", () => {
  const PARKED = {
    ts: "2026-10-31T09:55:00.000Z",
    minutes_ago: 5,
    request: "run the inbox triage",
    session_id: "0123456789abcdef",
    workspace: "/Users/sam/dev/pipeline",
    placement: "/Users/sam/dev/pipeline",
    question: "That session waits for approvals. New session, or at the computer?",
  };
  const VISUAL = {
    originTs: "2026-10-31T09:58:00.000Z",
    changeCount: 12,
    utterance: "what is on this screenshot",
    question: "Which session is this for?",
    minutesAgo: 2,
  };
  const CUT = {
    ts: "2026-10-31T09:59:00.000Z",
    session_id: "0123456789abcdef",
    answer_id: null,
    interrupted_text: "The subtitles are done, and the next step is",
    unplayed_texts: [],
  };

  test("an ordinary utterance goes to the classifier", () => {
    expect(codeGate({ context: context(), utterance: "capital of France", visualCapture: false })).toEqual({
      path: "jev",
    });
  });

  test("the spoken keyword skips the classifier and hands over the remainder", () => {
    expect(
      codeGate({ context: context(), utterance: "Quick answer: capital of France", visualCapture: false }),
    ).toEqual({ path: "keyword", utterance: "capital of France" });
  });

  /**
   * Each of these says the utterance is about something already in flight: the answer to a
   * question a parked request is waiting on, the follow-up to a screenshot. None of them is an
   * orphan question, whatever its words.
   */
  const skips: Array<[string, Partial<RoutingContext>, boolean, CodeGateSkip]> = [
    ["a parked request is waiting on an answer", { parked: PARKED }, false, "parked"],
    ["a visual request is waiting on a clarification", { pending_visual: VISUAL }, false, "pending-visual"],
    ["the utterance arrives with a clipboard capture", {}, true, "visual-capture"],
  ];
  for (const [name, overrides, visualCapture, reason] of skips) {
    test(`skipped: ${name}`, () => {
      expect(codeGate({ context: context(overrides), utterance: "capital of France", visualCapture })).toEqual({
        path: "skip",
        reason,
      });
    });
  }

  /**
   * A barge-in is not a skip. A short push-to-talk tap means "stop talking", and what follows
   * is as often a retry or an unrelated question as a reaction to the answer cut off — the
   * first live utterances showed both. Jev's `continues_listed` and `depends_on_prior` vetoes
   * already catch the reaction, with the interrupted session on its candidate list.
   */
  test("a fresh barge-in goes to the classifier, which decides", () => {
    expect(
      codeGate({ context: context({ interruption: CUT }), utterance: "capital of France", visualCapture: false }),
    ).toEqual({ path: "jev" });
  });

  test("an absent pending_visual is no visual, the same as null", () => {
    const { pending_visual: _dropped, ...rest } = context();
    expect(codeGate({ context: rest, utterance: "capital of France", visualCapture: false }).path).toBe("jev");
  });

  /**
   * The spoken keyword is the owner's explicit instruction about this utterance, so it wins
   * over a parked request: the person chose to ask a question now, and the park keeps standing
   * for the next utterance either way. A barge-in alongside changes nothing.
   */
  const keywordWins: Array<[string, Partial<RoutingContext>]> = [
    ["a parked request", { parked: PARKED }],
    ["a fresh barge-in", { interruption: CUT }],
    ["both at once", { parked: PARKED, interruption: CUT }],
  ];
  for (const [name, overrides] of keywordWins) {
    test(`the keyword outranks ${name}`, () => {
      expect(
        codeGate({ context: context(overrides), utterance: "quick answer: capital of France", visualCapture: false }),
      ).toEqual({ path: "keyword", utterance: "capital of France" });
    });
  }

  /**
   * A visual take is the one thing the keyword cannot override: the answerer is shown words
   * only, so a question about an image would be answered without the image.
   */
  const visualWins: Array<[string, Partial<RoutingContext>, boolean, CodeGateSkip]> = [
    ["a pending visual", { pending_visual: VISUAL }, false, "pending-visual"],
    ["a clipboard capture", {}, true, "visual-capture"],
    ["a capture over a parked request", { parked: PARKED }, true, "visual-capture"],
  ];
  for (const [name, overrides, visualCapture, reason] of visualWins) {
    test(`${name} still outranks the keyword`, () => {
      expect(
        codeGate({ context: context(overrides), utterance: "quick answer: what is this", visualCapture }),
      ).toEqual({ path: "skip", reason });
    });
  }

  test("without the keyword a parked request is reported before a visual, as before", () => {
    expect(
      codeGate({ context: context({ parked: PARKED, pending_visual: VISUAL }), utterance: "u", visualCapture: true }),
    ).toEqual({ path: "skip", reason: "parked" });
  });
});
