/**
 * The spoken override: a fixed phrase at the start of the utterance forces the quick path.
 *
 * When the person says "quick answer", the person is the classifier. The phrase is stripped
 * and the remainder goes straight to the answerer, past Jev and its vetoes — including the
 * length veto, deliberately: a keyword that then bounced to the router on a borderline
 * continuation score would reintroduce exactly the delay it exists to avoid. The answerer's
 * own `ROUTE` escape stays as the safety net.
 *
 * A short frozen table, not a pattern: an override that fires on a near-miss is a quick
 * answer nobody asked for, so only these exact words, at the very start, count.
 */

/** Hungarian spoken both ways dictation writes it, and English. Lower case, precomposed. */
export const QUICK_KEYWORDS = ["gyors válasz", "gyorsválasz", "quick answer"] as const;

export interface KeywordResult {
  /** The phrase was there, with something after it to answer. */
  forced: boolean;
  /** The remainder when forced; the utterance untouched otherwise. */
  utterance: string;
}

/**
 * Built once from the table: the phrase at the start, any run of whitespace where the table
 * has a space, then a colon, a comma, a period, whitespace or the end — so "quick answers" and
 * "gyors válaszokat" stay ordinary sentences. The period is there because dictation often
 * closes the phrase as a sentence of its own: "Gyors válasz. Mi a Kuramoto-modell?"
 */
const KEYWORD_PATTERN = new RegExp(
  `^\\s*(?:${QUICK_KEYWORDS.map((keyword) => keyword.split(" ").map(escape).join("\\s+")).join("|")})` +
    `(?:\\s*[:,.]|(?=\\s)|$)`,
  "iu",
);

export function quickKeyword(utterance: string): KeywordResult {
  // NFC first: dictation can emit "á" as "a" plus a combining accent, which is the same
  // spoken word and would otherwise miss the table's precomposed letter.
  const match = KEYWORD_PATTERN.exec(utterance.normalize("NFC"));
  if (match === null) return { forced: false, utterance };
  const remainder = utterance.normalize("NFC").slice(match[0].length).trim();
  // The phrase alone leaves nothing to answer: the router hears it as spoken and can ask.
  if (remainder === "") return { forced: false, utterance };
  return { forced: true, utterance: remainder };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
