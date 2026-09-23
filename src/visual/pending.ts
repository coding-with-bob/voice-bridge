import type { DecisionLogEntry } from "../contracts/decision.ts";

export interface PendingVisualRequest {
  originTs: string;
  changeCount: number;
  utterance: string;
  question: string;
  minutesAgo: number;
}

/** Derive one still-open visual clarification from the append-only decision log. */
export function pendingVisualRequest(
  entries: DecisionLogEntry[],
  now: Date,
  followupWindowMin: number,
): PendingVisualRequest | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.visual === undefined) continue;
    // The latest visual origin owns the clipboard. A newer delivered capture supersedes an
    // older clarification, and a delivered answer consumes its own origin.
    if (entry.decision?.action !== "clarify" || entry.resolves_visual !== undefined) return null;
    const ageMs = now.getTime() - Date.parse(entry.visual.origin_ts);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > followupWindowMin * 60_000) return null;
    const origin = entries.find((candidate) => candidate.ts === entry.visual!.origin_ts);
    if (origin === undefined) return null;
    return {
      originTs: entry.visual.origin_ts,
      changeCount: entry.visual.change_count,
      utterance: origin.utterance,
      question: entry.decision.question,
      minutesAgo: Math.floor(ageMs / 60_000),
    };
  }
  return null;
}
