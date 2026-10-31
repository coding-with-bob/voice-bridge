import { describe, expect, test } from "bun:test";
import { QUICK_KEYWORDS, quickKeyword } from "../../../src/router/quick/keyword.ts";

describe("quickKeyword — the spoken override", () => {
  test("the frozen variants", () => {
    expect([...QUICK_KEYWORDS]).toEqual(["gyors válasz", "gyorsválasz", "quick answer"]);
  });

  const forced: Array<[string, string]> = [
    ["gyors válasz mi Franciaország fővárosa", "mi Franciaország fővárosa"],
    ["gyorsválasz mi Franciaország fővárosa", "mi Franciaország fővárosa"],
    ["quick answer what is the capital of France", "what is the capital of France"],
    ["Gyors válasz: mi Franciaország fővárosa", "mi Franciaország fővárosa"],
    ["GYORSVÁLASZ, mi Franciaország fővárosa", "mi Franciaország fővárosa"],
    ["Quick Answer: what is the capital of France?", "what is the capital of France?"],
    ["quick answer , what is the capital of France", "what is the capital of France"],
    ["  quick answer:what is the capital of France  ", "what is the capital of France"],
    ["gyors   válasz mi Franciaország fővárosa", "mi Franciaország fővárosa"],
    // Dictation often closes the phrase as a sentence of its own.
    ["Gyors válasz. Mi a Kuramoto-modell?", "Mi a Kuramoto-modell?"],
    ["Quick answer. What is the capital of France?", "What is the capital of France?"],
    ["gyorsválasz .mi Franciaország fővárosa", "mi Franciaország fővárosa"],
  ];
  for (const [spoken, remainder] of forced) {
    test(`forced: ${JSON.stringify(spoken)}`, () => {
      expect(quickKeyword(spoken)).toEqual({ forced: true, utterance: remainder });
    });
  }

  /**
   * Dictation may hand over a decomposed accent (a + combining acute) where the table has the
   * precomposed letter. Both are the same spoken word, so both must match.
   */
  test("matches a decomposed accent the same as a precomposed one", () => {
    const decomposed = "gyors válasz mi Franciaország fővárosa";
    expect(quickKeyword(decomposed).forced).toBe(true);
  });

  const unforced = [
    "what is a quick answer in a quiz show",
    "quick answers are not always right",
    "gyors válaszokat kérek mostantól",
    "quickanswer what is the capital of France",
    "please quick answer what is the capital of France",
    "a gyors válasz ennyi volt",
    "",
  ];
  for (const spoken of unforced) {
    test(`not forced: ${JSON.stringify(spoken)}`, () => {
      expect(quickKeyword(spoken)).toEqual({ forced: false, utterance: spoken });
    });
  }

  /**
   * The phrase with nothing after it leaves the answerer nothing to answer. It goes to the
   * router as spoken, which asks what was meant, rather than to an answerer holding "".
   */
  test("the keyword alone is not forced", () => {
    expect(quickKeyword("Quick answer:")).toEqual({ forced: false, utterance: "Quick answer:" });
    expect(quickKeyword("gyors válasz")).toEqual({ forced: false, utterance: "gyors válasz" });
    expect(quickKeyword("Gyors válasz.")).toEqual({ forced: false, utterance: "Gyors válasz." });
  });
});
