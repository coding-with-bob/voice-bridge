/**
 * The answerer: stage three of the quick path, one headless model call that either answers
 * the question in a few spoken sentences or says `ROUTE`.
 *
 * It sees the stripped utterance and today's date, nothing else. No session, no context, no
 * tools: the gate has already argued that none of that is needed, and an answerer shown the
 * candidate sessions would start answering about them. The call goes through the router's
 * own `ModelCall` — in production `claudeCliCall`, the same launcher and the same stripped
 * invocation, so it needs no auth of its own.
 *
 * `ROUTE` is the answerer's own bail-out and the net under the keyword path, which skips the
 * classifier entirely. Like every other stage here it cannot fail loudly: an escape, an empty
 * reply, an error or a timeout all come back as a reason, and the utterance goes on to the
 * router exactly as it would have without the quick path.
 */
import { localDayStamp } from "../../contracts/spoken-log.ts";
import type { ModelCall } from "../model.ts";

/**
 * Past this the quick path has spent more than the session start it exists to save; the
 * router path is the answer. The CLI call kills its child on the same budget.
 */
export const QUICK_ANSWER_TIMEOUT_MS = 20_000;

/**
 * Frozen, like the gate's question texts: the escape list is what keeps a question about the
 * person's own things from being answered out of thin air, so a rewording is a deliberate
 * edit. Lists are asked for as a sentence because the reply is read aloud, and a county list
 * is a legitimate quick question.
 */
export const QUICK_ANSWER_SYSTEM_PROMPT =
  "You answer one spoken question for a voice assistant; your reply is read aloud by a text-to-speech voice. " +
  "Answer in Hungarian whatever language the question is in, unless the question itself asks for another " +
  "language; the person dictates in English because transcription is better there, but listens in Hungarian. " +
  "A word or term asked about in another language stays in that language inside the Hungarian sentence. " +
  "Answer in a few spoken sentences of plain prose: no markdown, no lists, " +
  "no headings, no preamble, no closing offer. Start with the answer itself. When asked to list things, name " +
  "them in a sentence. Keep to five sentences at most, unless the question itself asks for a longer or " +
  "more detailed answer; then give what it asks for. " +
  "If answering would need a file, a session, the screen, a tool, the person's own data or settings, or a " +
  "fact you cannot know (current news, prices, weather, anything after your training), reply with exactly " +
  "ROUTE and nothing else.";

/** The frozen text plus the date: the one fact of the moment the answerer is allowed. */
export function quickAnswerSystemPrompt(now: Date): string {
  return `${QUICK_ANSWER_SYSTEM_PROMPT}\n\nToday's date is ${localDayStamp(now)}.`;
}

export type QuickAnswerResult =
  | { kind: "answer"; text: string; latency_ms: number }
  | { kind: "route"; reason: string; latency_ms: number };

/**
 * The escape, however the model dressed it. Case-sensitive and anchored at the start: "Route
 * 66 is a highway" is an answer, while "ROUTE — this needs your calendar" opens with the
 * escape and is taken as one, because the safe reading of a mixed reply is the router.
 */
const ROUTE_PATTERN = /^[\s"'`*_]*ROUTE\b/;

export async function quickAnswer(input: {
  utterance: string;
  now: Date;
  model: string;
  modelCall: ModelCall;
  /** Overridable so a test can watch the budget fire without waiting 20 s. */
  timeoutMs?: number;
  clock?: () => number;
}): Promise<QuickAnswerResult> {
  const clock = input.clock ?? (() => performance.now());
  const timeoutMs = input.timeoutMs ?? QUICK_ANSWER_TIMEOUT_MS;
  const started = clock();
  const elapsed = () => Math.max(0, Math.round(clock() - started));

  // Raced rather than trusted: the CLI call enforces the budget by killing its child, but a
  // ModelCall is an interface, and the router's latency must not depend on every
  // implementation honouring it.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  let raw: string;
  let latencyMs: number;
  try {
    const response = await Promise.race([
      input.modelCall({
        system: quickAnswerSystemPrompt(input.now),
        user: input.utterance,
        model: input.model,
        timeoutMs,
      }),
      timeout,
    ]);
    if (response === "timeout") {
      return { kind: "route", reason: `answerer timeout: no answer within ${timeoutMs} ms`, latency_ms: elapsed() };
    }
    raw = response.raw;
    latencyMs = response.latencyMs;
  } catch (error) {
    return {
      kind: "route",
      reason: `answerer failed: ${error instanceof Error ? error.message : String(error)}`,
      latency_ms: elapsed(),
    };
  } finally {
    clearTimeout(timer);
  }

  const text = raw.trim();
  if (text === "") return { kind: "route", reason: "answerer returned an empty reply", latency_ms: latencyMs };
  if (ROUTE_PATTERN.test(text)) return { kind: "route", reason: "answerer said ROUTE", latency_ms: latencyMs };
  return { kind: "answer", text, latency_ms: latencyMs };
}

/**
 * Letters Hungarian writes and English never does. A German or Spanish answer can carry some
 * of them too; the cost of that mistake is a Hungarian prefix on a foreign sentence, which is
 * why a cheap test is good enough here.
 */
const HUNGARIAN_LETTERS = /[áéíóöőúüű]/iu;

/**
 * Unaccented Hungarian function words, for an answer that came back without its accents.
 * Chosen not to be English words ("a" and "is" are both, and are deliberately absent), and
 * two are required, so one stray "van" or "ami" in an English sentence does not flip it.
 */
const HUNGARIAN_WORDS = new Set([
  "az", "egy", "es", "hogy", "nem", "van", "vagy", "mint", "csak", "ami", "amely", "ez", "azt", "volt", "lesz", "kell", "meg",
]);

/** Hungarian by its letters or its function words; anything else is English. */
export function answerLanguage(text: string): "hu" | "en" {
  if (HUNGARIAN_LETTERS.test(text)) return "hu";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.filter((word) => HUNGARIAN_WORDS.has(word)).length >= 2 ? "hu" : "en";
}

/**
 * What is said out loud: the answer behind a fixed prefix, so a person who expected a
 * session to start hears at once that this was answered directly instead.
 */
export function spokenAnswer(answer: string, prefixes: { hu: string; en: string }): string {
  return `${prefixes[answerLanguage(answer)]} ${answer}`;
}
