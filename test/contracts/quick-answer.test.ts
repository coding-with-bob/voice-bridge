import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  AnswerDecisionSchema,
  JEV_ENDPOINT,
  JEV_MODEL,
  JEV_QUESTIONS,
  JEV_TIMEOUT_MS,
  QUICK_BRANCH_A_VETOES,
  QUICK_BRANCH_B_VETOES,
  QUICK_QUESTION_KEYS,
  QUICK_QUESTION_PREFIX,
  QUICK_QUESTION_TEXTS,
  QUICK_THRESHOLDS,
  QuickGateVerdictSchema,
  QuickLogSchema,
  QuickScoresSchema,
} from "../../src/contracts/quick-answer.ts";
import { DecisionLogEntrySchema, parseRouterDecision } from "../../src/contracts/decision.ts";

const SCORES = {
  continues_listed: 0.1,
  depends_on_prior: 0.1,
  needs_capability: 0.1,
  about_own_setup: 0.1,
  is_work_instruction: 0.1,
  is_social_act: 0.0,
  wants_long_answer: 0.1,
  general_knowledge_answerable: 0.9,
};

describe("C8 quick answer — the frozen gate definition", () => {
  test("pins the classifier, its endpoint and the time it is allowed", () => {
    expect(JEV_MODEL).toBe("jev-1.13.0");
    expect(JEV_ENDPOINT).toBe("https://api.typesafe.ai/v1/systemone");
    expect(JEV_TIMEOUT_MS).toBe(1_500);
  });

  test("pins the thresholds the replay was measured with", () => {
    expect(QUICK_THRESHOLDS).toEqual({ positive: 0.6, social: 0.8, veto: 0.5, fixture_margin: 0.05 });
  });

  test("asks exactly the eight measured questions, in the measured order", () => {
    expect(QUICK_QUESTION_KEYS).toEqual([
      "continues_listed",
      "depends_on_prior",
      "needs_capability",
      "about_own_setup",
      "is_work_instruction",
      "is_social_act",
      "wants_long_answer",
      "general_knowledge_answerable",
    ]);
    expect(Object.keys(JEV_QUESTIONS)).toEqual([...QUICK_QUESTION_KEYS]);
  });

  test("every question is a noul instruction carrying the shared prefix", () => {
    for (const key of QUICK_QUESTION_KEYS) {
      expect(JEV_QUESTIONS[key]).toEqual({
        type: "noul",
        instructions: QUICK_QUESTION_PREFIX + QUICK_QUESTION_TEXTS[key],
      });
    }
  });

  /**
   * The texts are a measured artifact, not prose to polish: every threshold above was read
   * off scores these exact strings produced, and a reworded question is a different
   * classifier. The fingerprint makes an edit impossible to slip through — updating it is the
   * deliberate step, and it belongs in the same commit as a fresh replay run.
   */
  test("the question texts are byte-identical to the ones the replay measured", () => {
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ prefix: QUICK_QUESTION_PREFIX, texts: QUICK_QUESTION_TEXTS }))
      .digest("hex");
    expect(fingerprint).toBe("bc9eb0019a0952986b82c31a133d76e67d34d12fa2f2e70d33a9e48a552edf05");
  });

  test("branch A is vetoed by all six vetoes, branch B by the four that are not about work", () => {
    const sorted = (keys: readonly string[]): string[] => [...keys].sort();
    expect(sorted(QUICK_BRANCH_A_VETOES)).toEqual(
      sorted([
        "continues_listed",
        "depends_on_prior",
        "needs_capability",
        "about_own_setup",
        "is_work_instruction",
        "wants_long_answer",
      ]),
    );
    expect(sorted(QUICK_BRANCH_B_VETOES)).toEqual(
      sorted(["continues_listed", "depends_on_prior", "needs_capability", "wants_long_answer"]),
    );
  });
});

describe("C8 quick scores", () => {
  test("accepts eight probabilities", () => {
    expect(QuickScoresSchema.parse(SCORES)).toEqual(SCORES);
  });

  test("a missing key is not a score set — a silent default would open or close the gate", () => {
    const { is_social_act: _dropped, ...rest } = SCORES;
    expect(() => QuickScoresSchema.parse(rest)).toThrow();
  });

  test("rejects values outside 0..1", () => {
    expect(() => QuickScoresSchema.parse({ ...SCORES, needs_capability: 1.2 })).toThrow();
    expect(() => QuickScoresSchema.parse({ ...SCORES, needs_capability: -0.1 })).toThrow();
  });
});

describe("C8 gate verdict", () => {
  test("an open verdict names the branch that opened it", () => {
    expect(QuickGateVerdictSchema.parse({ open: true, branch: "answerable" })).toEqual({
      open: true,
      branch: "answerable",
    });
    expect(QuickGateVerdictSchema.parse({ open: true, branch: "social" }).open).toBe(true);
    expect(() => QuickGateVerdictSchema.parse({ open: true })).toThrow();
  });

  test("a closed verdict carries no branch", () => {
    expect(QuickGateVerdictSchema.parse({ open: false })).toEqual({ open: false });
  });
});

describe("C8 answer decision", () => {
  test("accepts the answer and the line that was spoken", () => {
    const parsed = AnswerDecisionSchema.parse({
      action: "answer",
      answer: "Paris.",
      spoken: "Quick answer: Paris.",
    });
    expect(parsed.spoken).toBe("Quick answer: Paris.");
  });

  test("an empty answer is not an answer", () => {
    expect(() => AnswerDecisionSchema.parse({ action: "answer", answer: "", spoken: "x" })).toThrow();
    expect(() => AnswerDecisionSchema.parse({ action: "answer", answer: "x", spoken: "" })).toThrow();
  });

  /**
   * The router model addresses sessions; it does not answer questions. `answer` is written by
   * the quick path alone, so a model that emits it has produced an invalid decision and goes
   * to the fallback like any other — it can never skip the gate by naming the action.
   */
  test("the router model's vocabulary does not contain answer", () => {
    const result = parseRouterDecision({ action: "answer", answer: "Paris.", spoken: "Paris." });
    expect(result.ok).toBe(false);
  });
});

describe("C8 quick log field", () => {
  test("a Jev pass records the scores, the classifier and its latency", () => {
    const parsed = QuickLogSchema.parse({ via: "jev", scores: SCORES, model: JEV_MODEL, latency_ms: 190 });
    expect(parsed.via).toBe("jev");
  });

  test("a keyword pass records no classifier, because none was asked", () => {
    expect(QuickLogSchema.parse({ via: "keyword" })).toEqual({ via: "keyword" });
    expect(() => QuickLogSchema.parse({ via: "keyword", scores: SCORES })).toThrow();
  });

  test("a Jev entry must say which classifier answered and how long it took", () => {
    expect(() => QuickLogSchema.parse({ via: "jev", scores: SCORES, latency_ms: 190 })).toThrow();
    expect(() => QuickLogSchema.parse({ via: "jev", scores: SCORES, model: JEV_MODEL })).toThrow();
  });

  test("an abandoned quick path says it routed, and why", () => {
    const timedOut = { via: "jev", model: JEV_MODEL, latency_ms: 1500, outcome: "routed", reason: "timeout" };
    expect(QuickLogSchema.parse(timedOut).outcome).toBe("routed");
    const bailed = { via: "keyword", outcome: "routed", reason: "answerer said ROUTE" };
    expect(QuickLogSchema.parse(bailed).reason).toBe("answerer said ROUTE");
  });

  test("outcome and reason come together or not at all", () => {
    expect(() => QuickLogSchema.parse({ via: "keyword", outcome: "routed" })).toThrow();
    expect(() => QuickLogSchema.parse({ via: "keyword", reason: "why" })).toThrow();
  });
});

describe("C5 decision log entry, with the quick path", () => {
  const routed = {
    ts: "2026-10-31T10:00:00.000Z",
    utterance: "what is the capital of France",
    context_digest: "3 candidates; no recent interaction",
    decision: { action: "continue", session_id: "sess-1", request: "r", ack: "a" },
    latency_ms: 1840,
    model: "claude-opus-5",
    target_session_id: "sess-1",
    executed: true,
    reachback: false,
    peeked: false,
    fallback: false,
  };
  const answered = {
    ...routed,
    decision: { action: "answer", answer: "Paris.", spoken: "Quick answer: Paris." },
    model: "claude-sonnet-5-5",
    target_session_id: null,
    executed: false,
    quick: { via: "jev", scores: SCORES, model: JEV_MODEL, latency_ms: 190 },
  };

  test("accepts a sessionless answer entry", () => {
    const parsed = DecisionLogEntrySchema.parse(answered);
    expect(parsed.decision?.action).toBe("answer");
    expect(parsed.quick?.via).toBe("jev");
  });

  test("an answer reached no session, so it can be neither executed nor targeted", () => {
    expect(() => DecisionLogEntrySchema.parse({ ...answered, executed: true })).toThrow();
    expect(() => DecisionLogEntrySchema.parse({ ...answered, target_session_id: "sess-1" })).toThrow();
  });

  test("an answer always says how it got onto the quick path", () => {
    const { quick: _dropped, ...rest } = answered;
    expect(() => DecisionLogEntrySchema.parse(rest)).toThrow();
  });

  test("an answer entry cannot also claim the quick path was abandoned", () => {
    const contradictory = {
      ...answered,
      quick: { via: "keyword", outcome: "routed", reason: "answerer said ROUTE" },
    };
    expect(() => DecisionLogEntrySchema.parse(contradictory)).toThrow();
  });

  test("a routed entry may record the quick path it tried and abandoned", () => {
    const abandoned = {
      ...routed,
      quick: { via: "jev", scores: SCORES, model: JEV_MODEL, latency_ms: 210, outcome: "routed", reason: "gate closed" },
    };
    expect(DecisionLogEntrySchema.parse(abandoned).quick?.outcome).toBe("routed");
  });

  test("a routed entry's quick record must be an abandoned one", () => {
    const claimsAnswered = { ...routed, quick: { via: "keyword" } };
    expect(() => DecisionLogEntrySchema.parse(claimsAnswered)).toThrow();
  });

  test("the model's own answer is never a routable decision_as_routed", () => {
    const smuggled = { ...routed, decision_as_routed: answered.decision };
    expect(() => DecisionLogEntrySchema.parse(smuggled)).toThrow();
  });
});
