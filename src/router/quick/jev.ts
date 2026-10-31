/**
 * The Jev client: one call to TypeSafe System One, eight `noul` scores back.
 *
 * It sits in front of the router on every utterance, so it is built to cost nothing when it
 * fails: one request, a hard 1.5 s budget, no retry, and every failure — no key, a timeout, a
 * refused connection, a bad status, a body that does not hold all eight scores — comes back as
 * a typed result rather than an exception. Whatever goes wrong here, the utterance goes on to
 * the router exactly as it would have without the quick path.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  JEV_ENDPOINT,
  JEV_MODEL,
  JEV_QUESTIONS,
  JEV_TIMEOUT_MS,
  QUICK_QUESTION_KEYS,
  QuickScoresSchema,
  type QuickScores,
} from "../../contracts/quick-answer.ts";

/**
 * What Jev is shown — the router's own context, in the field names and truncations the
 * replay was measured with (see `jevState` in ./gate.ts for where each field comes from).
 * Displayed history only: the shared question prefix tells Jev to judge the utterance alone.
 */
export interface JevState {
  utterance: string;
  /** ISO timestamp of the utterance. */
  now: string;
  candidates: JevCandidate[];
  projects: JevProject[];
  exchanges: JevExchange[];
}

export interface JevCandidate {
  /** An eight-character prefix: enough to tell sessions apart, without a full id to latch onto. */
  id: string;
  title: string | null;
  workspace: string | null;
  minutes_ago: number;
  recent_requests: string[];
  spoken_tail: string[];
}

/** Optional fields are omitted rather than null — the shape the replay sent. */
export interface JevProject {
  name: string;
  description?: string;
  recent_requests?: string[];
}

export interface JevExchange {
  id: string;
  minutes_ago: number;
  utterance: string;
  action: string;
  /** Id prefix of the session it went to; null for an exchange that reached none. */
  target: string | null;
  reply: string | null;
}

export interface JevUsage {
  input_tokens: number;
  output_tokens: number;
}

export type JevFailureKind = "no-key" | "timeout" | "network" | "http" | "malformed";

export type JevResult =
  | { ok: true; scores: QuickScores; usage: JevUsage | null; latency_ms: number }
  | { ok: false; kind: JevFailureKind; detail: string; latency_ms: number };

export interface JevDeps {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  env?: Record<string, string | undefined>;
  /** The key file; defaults to `~/.config/bob/typesafe.env`. */
  keyFile?: string;
  /** Overridable so a test can watch the timeout fire without waiting 1.5 s. */
  timeoutMs?: number;
  /** Milliseconds, monotonic enough for a latency reading. */
  clock?: () => number;
}

export const TYPESAFE_KEY_VAR = "TYPESAFE_API_KEY";

export function defaultTypesafeKeyFile(): string {
  return join(homedir(), ".config", "bob", "typesafe.env");
}

/** `answers[key].noul`; any other per-question fields are Jev's business, not ours. */
const JevResponseSchema = z.object({
  answers: z.record(z.string(), z.object({ noul: z.unknown() }).partial()),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish(),
});

/** Error bodies are quoted for the log reader, never at length. */
const DETAIL_MAX = 160;

export async function askJev(state: JevState, deps: JevDeps = {}): Promise<JevResult> {
  const clock = deps.clock ?? (() => performance.now());
  const started = clock();
  const elapsed = () => Math.max(0, Math.round(clock() - started));

  const key = resolveTypesafeKey({ env: deps.env, keyFile: deps.keyFile });
  if (key === null) {
    return {
      ok: false,
      kind: "no-key",
      detail: `no ${TYPESAFE_KEY_VAR} in the environment or ${deps.keyFile ?? defaultTypesafeKeyFile()}`,
      latency_ms: elapsed(),
    };
  }
  // The key must never reach the decision log, whatever an error body chooses to echo.
  const redact = (text: string) => text.split(key).join("…");
  const timeoutMs = deps.timeoutMs ?? JEV_TIMEOUT_MS;

  let response: Response;
  let text: string;
  try {
    response = await (deps.fetch ?? fetch)(JEV_ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: JEV_MODEL, state, questions: JEV_QUESTIONS }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Reading the body is inside the same budget: a server that sends headers and then
    // stalls is as late as one that never answered.
    text = await response.text();
  } catch (error) {
    if (isTimeout(error)) {
      return { ok: false, kind: "timeout", detail: `no answer within ${timeoutMs} ms`, latency_ms: elapsed() };
    }
    return { ok: false, kind: "network", detail: redact(describe(error)), latency_ms: elapsed() };
  }

  if (!response.ok) {
    const excerpt = redact(text.replace(/\s+/g, " ").trim()).slice(0, DETAIL_MAX);
    return {
      ok: false,
      kind: "http",
      detail: `HTTP ${response.status}${excerpt === "" ? "" : ` ${excerpt}`}`,
      latency_ms: elapsed(),
    };
  }

  const latency = elapsed();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, kind: "malformed", detail: "response body is not JSON", latency_ms: latency };
  }
  const parsed = JevResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, kind: "malformed", detail: "response has no answers object", latency_ms: latency };
  }
  const scores = QuickScoresSchema.safeParse(
    Object.fromEntries(QUICK_QUESTION_KEYS.map((key) => [key, parsed.data.answers[key]?.noul])),
  );
  if (!scores.success) {
    const missing = scores.error.issues.map((issue) => issue.path.join(".")).join(", ");
    return { ok: false, kind: "malformed", detail: `bad or missing scores: ${missing}`, latency_ms: latency };
  }
  return { ok: true, scores: scores.data, usage: parsed.data.usage ?? null, latency_ms: latency };
}

/**
 * The bearer key: an environment variable that is already set wins, else the key file.
 *
 * The file exists because the push-to-talk launcher starts `bob route` with a minimal
 * environment, so a key exported by a shell profile never arrives. It is the same KEY=VALUE
 * shape as the other `.env` files that travel by hand; the usual dressing (comments, `export`,
 * quotes) is tolerated because a hand-edited file will grow some. An unreadable file is no
 * key, not an error — the quick path is an optimisation, and its absence is the router path.
 */
export function resolveTypesafeKey(options: {
  env?: Record<string, string | undefined>;
  keyFile?: string;
}): string | null {
  const env = options.env ?? process.env;
  const fromEnv = env[TYPESAFE_KEY_VAR]?.trim() ?? "";
  if (fromEnv !== "") return fromEnv;

  let content: string;
  try {
    content = readFileSync(options.keyFile ?? defaultTypesafeKeyFile(), "utf8");
  } catch {
    return null;
  }
  for (const line of content.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match === null || match[1] !== TYPESAFE_KEY_VAR) continue;
    const value = unquote(match[2]!);
    if (value !== "") return value;
  }
  return null;
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value);
  return (quoted === null ? value : quoted[2]!).trim();
}

/** AbortSignal.timeout rejects with a DOMException named TimeoutError, not an Error subclass everywhere. */
function isTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
