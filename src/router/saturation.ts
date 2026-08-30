/**
 * How full a session's context already is, before anything more is sent to it.
 *
 * A recurring workflow routed with `continue` accumulates context monotonically, and
 * nothing in this path compacts it: autocompact is off machine-wide and Omnigent's
 * cold-resume replays the full history (`compaction_idx=None` in every runner log). The
 * FetchEpisodes session died of exactly this on 2026-08-30, at 174542/200000.
 *
 * Two routes to one number, in preference order:
 *
 * 1. **The pool.** Omnigent already measures this and publishes it per session, as
 *    `omnigent.last_context_tokens` / `omnigent.last_context_window` — and it is on the
 *    session list the router already fetches, so it costs no extra request. It also
 *    carries the session's *own* window, which is the part that must never be assumed:
 *    measured on 2026-08-30, one live session reported 1000000 and another 200000.
 * 2. **The transcript.** When the pool publishes no counters, the session's Claude
 *    transcript is read instead — found by the `external_session_id` the pool does give.
 *
 * These are not two opinions about the fill. Measured against two live sessions on
 * 2026-08-30 — one on each window size — the pool's number equalled the transcript sum
 * exactly, delta 0. The fallback exists for absence, not for disagreement.
 *
 * The transcript read has one trap worth the code it costs. When a turn dies on "Prompt is
 * too long", the last usage-bearing row is a `<synthetic>` one whose counters are all zero.
 * Read naively, "the last usage line" reports an *empty* context for precisely the session
 * that is full — the guard would have stayed silent on the session that motivated it. So a
 * reading must come from a real model's row and carry real tokens.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoolSession } from "../omnigent/parse.ts";

/** Below this the routing is untouched; a session with room needs no help. */
export const SOFT_FILL = 0.6;
/**
 * At or above this a follow-up is compacted before it is delivered.
 *
 * Deliberately well under the wall. The observed ceiling is ~90% of nominal — Claude Code
 * reserves the top for the answer itself, and the pane says so in as many words ("81%
 * context … Context low (9% remaining)", captured live 2026-08-30). The session that died
 * did so at 87.3%. 75% buys roughly twelve points of headroom, which is a decision about
 * how much room a compaction needs, not a number to tune without live data.
 */
export const HARD_FILL = 0.75;

/** How full, and where the number came from — the source travels so the log can say. */
export interface Fill {
  /** Tokens the last turn actually carried: input plus both cache counters. */
  tokens: number;
  /** This session's own window. Never a constant. */
  window: number;
  /** `tokens / window`, in 0..1. */
  ratio: number;
  source: "pool" | "transcript";
}

/**
 * Which branch of the ladder a fill lands on. An unknown fill is `clear`: the guard changes
 * routing only on a measurement, never on the absence of one.
 */
export type SaturationBand = "clear" | "soft" | "hard";

export function bandFor(ratio: number | null): SaturationBand {
  if (ratio === null || !Number.isFinite(ratio)) return "clear";
  if (ratio >= HARD_FILL) return "hard";
  if (ratio >= SOFT_FILL) return "soft";
  return "clear";
}

/** The reading Omnigent already took, when it took one. */
export function fillFromPool(session: PoolSession): Fill | null {
  const tokens = session.context_tokens;
  const window = session.context_window;
  if (tokens === null || window === null) return null;
  if (!(window > 0) || tokens < 0) return null;
  return { tokens, window, ratio: tokens / window, source: "pool" };
}

/**
 * The same reading, taken from the session's own Claude transcript.
 *
 * The file is located by session id rather than by workspace slug: the slug is derived from
 * a path we would have to re-derive identically, while the id is unique across the tree and
 * the pool hands it to us. Scanned front to back keeping the last valid reading — the file
 * runs to hundreds of kilobytes, but this path only runs when the pool published nothing.
 */
export function fillFromTranscript(externalSessionId: string, projectsDir: string): Fill | null {
  const path = findTranscript(externalSessionId, projectsDir);
  if (path === null) return null;

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return null;
  }

  let latest: { tokens: number; model: string } | null = null;
  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // One torn line does not invalidate the rest of the transcript.
      continue;
    }
    const reading = readingOf(row);
    if (reading !== null) latest = reading;
  }
  if (latest === null) return null;

  const window = windowForModel(latest.model);
  return { tokens: latest.tokens, window, ratio: latest.tokens / window, source: "transcript" };
}

/** The pool's number when there is one, else the transcript's. */
export function readFill(
  session: PoolSession,
  options: { projectsDir: string },
): Fill | null {
  const fromPool = fillFromPool(session);
  if (fromPool !== null) return fromPool;
  if (session.external_session_id === null) return null;
  return fillFromTranscript(session.external_session_id, options.projectsDir);
}

/**
 * A usage row that says something. Rows without usage are skipped, and so are the two kinds
 * that would lie: a `<synthetic>` model (the shape a "Prompt is too long" death leaves
 * behind) and an all-zero count, neither of which describes a context that exists.
 */
function readingOf(row: unknown): { tokens: number; model: string } | null {
  if (row === null || typeof row !== "object") return null;
  const message = (row as Record<string, unknown>).message;
  if (message === null || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  const model = record.model;
  if (typeof model !== "string" || model === "" || model === "<synthetic>") return null;
  const usage = record.usage;
  if (usage === null || typeof usage !== "object") return null;
  const counters = usage as Record<string, unknown>;
  const tokens =
    asCount(counters.input_tokens) +
    asCount(counters.cache_read_input_tokens) +
    asCount(counters.cache_creation_input_tokens);
  if (tokens <= 0) return null;
  return { tokens, model };
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The window a transcript's model name implies. Only the long-context suffix moves it: the
 * same model id with and without `[1m]` is the difference between a session that is nearly
 * full and one that has barely started.
 */
function windowForModel(model: string): number {
  return model.includes("[1m]") ? 1_000_000 : 200_000;
}

/** `<projectsDir>/<workspace-slug>/<external-session-id>.jsonl`, whatever the slug is. */
function findTranscript(externalSessionId: string, projectsDir: string): string | null {
  const file = `${externalSessionId}.jsonl`;
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const slug of slugs) {
    const candidate = join(projectsDir, slug, file);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
