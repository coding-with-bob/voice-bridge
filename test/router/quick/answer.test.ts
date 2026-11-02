import { describe, expect, test } from "bun:test";
import {
  answerLanguage,
  QUICK_ANSWER_SYSTEM_PROMPT,
  QUICK_ANSWER_TIMEOUT_MS,
  quickAnswer,
  quickAnswerSystemPrompt,
  spokenAnswer,
} from "../../../src/router/quick/answer.ts";
import type { ModelCall, ModelRequest } from "../../../src/router/model.ts";

/** Local noon, so the local date is the same in every time zone the suite might run in. */
const NOW = new Date(2026, 10, 1, 12, 0, 0);
const MODEL = "claude-sonnet-5-5";

const replying = (raw: string, latencyMs = 900): ModelCall => async () => ({ raw, latencyMs });

describe("the answerer's prompt", () => {
  test("asks for a few spoken sentences in Hungarian whatever the question's language, with ROUTE as the one escape", () => {
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("Answer in Hungarian whatever language the question is in");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("unless the question itself asks for another language");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("few spoken sentences");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("no markdown");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("no lists");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("five sentences at most");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("no preamble");
    expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain("reply with exactly ROUTE and nothing else");
    for (const need of ["a file", "a session", "the screen", "a tool", "own data or settings", "cannot know"]) {
      expect(QUICK_ANSWER_SYSTEM_PROMPT).toContain(need);
    }
  });

  test("gives today's local date after the frozen text", () => {
    expect(quickAnswerSystemPrompt(NOW)).toBe(`${QUICK_ANSWER_SYSTEM_PROMPT}\n\nToday's date is 2026-11-01.`);
  });
});

describe("quickAnswer — one call, an answer or a reason to route", () => {
  test("sends the stripped utterance alone, on the configured model, with the 20 s budget", async () => {
    let seen = null as ModelRequest | null;
    await quickAnswer({
      utterance: "Mi a Kuramoto-modell?",
      now: NOW,
      model: MODEL,
      modelCall: async (request) => {
        seen = request;
        return { raw: "Egy csatolt oszcillátor modell.", latencyMs: 1 };
      },
    });
    expect(seen).toEqual({
      system: quickAnswerSystemPrompt(NOW),
      user: "Mi a Kuramoto-modell?",
      model: MODEL,
      timeoutMs: QUICK_ANSWER_TIMEOUT_MS,
    });
    expect(QUICK_ANSWER_TIMEOUT_MS).toBe(20_000);
  });

  test("an answer comes back trimmed, with the call's latency", async () => {
    const result = await quickAnswer({
      utterance: "capital of France",
      now: NOW,
      model: MODEL,
      modelCall: replying("  Paris is the capital of France.\n", 1234),
    });
    expect(result).toEqual({ kind: "answer", text: "Paris is the capital of France.", latency_ms: 1234 });
  });

  const routes: Array<[string, string]> = [
    ["ROUTE", "answerer said ROUTE"],
    [" ROUTE\n", "answerer said ROUTE"],
    ["ROUTE.", "answerer said ROUTE"],
    ["`ROUTE`", "answerer said ROUTE"],
    ["**ROUTE**", "answerer said ROUTE"],
    // Precision-first: a reply that opens with the escape is the escape, whatever follows.
    ["ROUTE — this needs your calendar.", "answerer said ROUTE"],
    ["", "answerer returned an empty reply"],
    ["   \n ", "answerer returned an empty reply"],
  ];
  for (const [raw, reason] of routes) {
    test(`routes on ${JSON.stringify(raw)}`, async () => {
      const result = await quickAnswer({ utterance: "u", now: NOW, model: MODEL, modelCall: replying(raw, 700) });
      expect(result).toEqual({ kind: "route", reason, latency_ms: 700 });
    });
  }

  test("a sentence that merely starts with the word Route is an answer", async () => {
    const result = await quickAnswer({
      utterance: "what is route 66",
      now: NOW,
      model: MODEL,
      modelCall: replying("Route 66 is a historic US highway."),
    });
    expect(result.kind).toBe("answer");
  });

  test("a failed call is a reason, not an exception", async () => {
    const result = await quickAnswer({
      utterance: "u",
      now: NOW,
      model: MODEL,
      modelCall: async () => {
        throw new Error("llmp claude -p exited 1 after 300ms: Not logged in");
      },
    });
    expect(result.kind).toBe("route");
    if (result.kind === "route") {
      expect(result.reason).toBe("answerer failed: llmp claude -p exited 1 after 300ms: Not logged in");
    }
  });

  /**
   * The budget holds whatever the call does: a ModelCall that never settles must not keep
   * the utterance from the router past it.
   */
  test("a call that outlives the budget is a timeout", async () => {
    const started = performance.now();
    const result = await quickAnswer({
      utterance: "u",
      now: NOW,
      model: MODEL,
      timeoutMs: 30,
      modelCall: () => new Promise(() => {}),
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.kind).toBe("route");
    if (result.kind === "route") expect(result.reason).toBe("answerer timeout: no answer within 30 ms");
  });
});

describe("the spoken prefix — chosen by the language of the answer", () => {
  const languages: Array<[string, "hu" | "en"]> = [
    ["Paris is the capital of France.", "en"],
    ["This is a test, and it is not a long one.", "en"],
    ["Franciaország fővárosa Párizs.", "hu"],
    // Dictation and some models drop the accents; the function words still say Hungarian.
    ["Budapest a fovaros, es nem Debrecen, hogy pontos legyek.", "hu"],
    ["Ez egy csatolt oszcillator modell.", "hu"],
    ["", "en"],
  ];
  for (const [text, language] of languages) {
    test(`${JSON.stringify(text)} reads as ${language}`, () => {
      expect(answerLanguage(text)).toBe(language);
    });
  }

  const prefixes = { hu: "Gyors válasz:", en: "Quick answer:" };
  test("a Hungarian answer is spoken behind the Hungarian prefix", () => {
    expect(spokenAnswer("Franciaország fővárosa Párizs.", prefixes)).toBe("Gyors válasz: Franciaország fővárosa Párizs.");
  });
  test("anything else behind the English one", () => {
    expect(spokenAnswer("Paris.", prefixes)).toBe("Quick answer: Paris.");
  });
});
