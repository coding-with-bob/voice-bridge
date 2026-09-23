import { expect, test } from "bun:test";
import type { DecisionLogEntry } from "../../src/contracts/decision.ts";
import { pendingVisualRequest } from "../../src/visual/pending.ts";

const START = "2026-09-23T12:00:00.000Z";
const NOW = new Date("2026-09-23T12:03:00.000Z");

function entry(ts: string, action: "clarify" | "new", origin = START): DecisionLogEntry {
  return {
    ts, utterance: "Read the text in the image", context_digest: "none",
    decision: action === "clarify"
      ? { action, question: "Which session?" }
      : { action, cwd: "/tmp", request: "Read it", ack: "New session." },
    visual: { change_count: 42, origin_ts: origin },
    latency_ms: 1, model: "model", target_session_id: action === "new" ? "s1" : null,
    executed: action === "new", reachback: false, peeked: false, fallback: false,
  };
}

test("a visual clarification expires and a newer visual capture supersedes it", () => {
  const first = entry(START, "clarify");
  expect(pendingVisualRequest([first], NOW, 30)?.changeCount).toBe(42);
  expect(pendingVisualRequest([first], new Date("2026-09-23T12:31:00.000Z"), 30)).toBeNull();
  const newer = entry("2026-09-23T12:02:00.000Z", "new", "2026-09-23T12:02:00.000Z");
  expect(pendingVisualRequest([first, newer], NOW, 30)).toBeNull();
});

test("a repeated clarification keeps the original request and is consumed once", () => {
  const first = entry(START, "clarify");
  const again = entry("2026-09-23T12:01:00.000Z", "clarify");
  again.utterance = "start a new one";
  const pending = pendingVisualRequest([first, again], NOW, 30);
  expect(pending?.utterance).toBe(first.utterance);
  expect(pending?.question).toBe("Which session?");
  const answered = entry("2026-09-23T12:02:00.000Z", "new");
  answered.resolves_visual = START;
  expect(pendingVisualRequest([first, again, answered], NOW, 30)).toBeNull();
});
