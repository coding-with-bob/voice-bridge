import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askJev, resolveTypesafeKey, type JevDeps, type JevState } from "../../../src/router/quick/jev.ts";
import {
  JEV_ENDPOINT,
  JEV_MODEL,
  JEV_QUESTIONS,
  QUICK_QUESTION_KEYS,
  type QuickScores,
} from "../../../src/contracts/quick-answer.ts";

const KEY = "ts-test-key-0123456789";

const STATE: JevState = {
  utterance: "what is the capital of France",
  now: "2026-10-31T10:00:00.000Z",
  candidates: [],
  projects: [{ name: "website" }],
  exchanges: [],
};

const SCORES: QuickScores = {
  continues_listed: 0.05,
  depends_on_prior: 0.04,
  needs_capability: 0.06,
  about_own_setup: 0.03,
  is_work_instruction: 0.02,
  is_social_act: 0.01,
  wants_long_answer: 0.04,
  general_knowledge_answerable: 0.96,
};

/** The response shape System One returns: one object per question, the score under `noul`. */
function jevBody(scores: Partial<QuickScores> = SCORES): unknown {
  return {
    answers: Object.fromEntries(Object.entries(scores).map(([key, noul]) => [key, { noul }])),
    usage: { input_tokens: 6300, output_tokens: 160 },
  };
}

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch that records what it was asked and answers with whatever the test scripts. */
function scriptedFetch(respond: (call: Call) => Response | Promise<Response>): {
  fetch: NonNullable<JevDeps["fetch"]>;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: NonNullable<JevDeps["fetch"]> = async (input, init) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** No key file anywhere: a test that wants the file writes one. */
const NO_FILE = join(tmpdir(), "bob-jev-test-no-such-file.env");

const deps = (overrides: Partial<JevDeps> = {}): JevDeps => ({
  env: { TYPESAFE_API_KEY: KEY },
  keyFile: NO_FILE,
  ...overrides,
});

function keyFile(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "bob-jev-")), "typesafe.env");
  writeFileSync(path, content);
  return path;
}

describe("askJev — one call, frozen questions", () => {
  test("posts the model, the state and the frozen questions with a bearer key", async () => {
    const { fetch, calls } = scriptedFetch(() => json(jevBody()));
    const result = await askJev(STATE, deps({ fetch }));

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(JEV_ENDPOINT);
    expect(calls[0]!.init.method).toBe("POST");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      model: JEV_MODEL,
      state: STATE,
      questions: JEV_QUESTIONS,
    });
  });

  test("reads every question's noul score, and the usage", async () => {
    const { fetch } = scriptedFetch(() => json(jevBody()));
    const result = await askJev(STATE, deps({ fetch }));
    if (!result.ok) throw new Error(result.detail);
    expect(result.scores).toEqual(SCORES);
    expect(Object.keys(result.scores)).toEqual([...QUICK_QUESTION_KEYS]);
    expect(result.usage).toEqual({ input_tokens: 6300, output_tokens: 160 });
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
  });

  test("a response without usage still yields the scores", async () => {
    const { fetch } = scriptedFetch(() => json({ answers: (jevBody() as { answers: unknown }).answers }));
    const result = await askJev(STATE, deps({ fetch }));
    expect(result.ok && result.usage).toBeNull();
  });
});

describe("askJev — every failure is a result, never a throw", () => {
  test("no key anywhere: nothing is sent", async () => {
    const { fetch, calls } = scriptedFetch(() => json(jevBody()));
    const result = await askJev(STATE, deps({ fetch, env: {} }));
    expect(result).toMatchObject({ ok: false, kind: "no-key" });
    expect(calls).toHaveLength(0);
  });

  test("a non-2xx status is an http failure naming the status", async () => {
    const { fetch } = scriptedFetch(() => new Response("upstream overloaded", { status: 503 }));
    const result = await askJev(STATE, deps({ fetch }));
    expect(result).toMatchObject({ ok: false, kind: "http" });
    if (!result.ok) expect(result.detail).toContain("503");
  });

  test("an error body never leaks the key into the log", async () => {
    const { fetch } = scriptedFetch(() => new Response(`bad key ${KEY}`, { status: 401 }));
    const result = await askJev(STATE, deps({ fetch }));
    if (result.ok) throw new Error("expected a failure");
    expect(result.detail).not.toContain(KEY);
  });

  /**
   * A missing score is not a zero. Defaulting it would silently open the gate (a missing veto)
   * or close it (a missing positive) on a response nobody looked at.
   */
  test("a response missing one question's score is malformed", async () => {
    const { wants_long_answer: _dropped, ...partial } = SCORES;
    const { fetch } = scriptedFetch(() => json(jevBody(partial)));
    expect(await askJev(STATE, deps({ fetch }))).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("a score outside 0..1 is malformed", async () => {
    const { fetch } = scriptedFetch(() => json(jevBody({ ...SCORES, needs_capability: 7 })));
    expect(await askJev(STATE, deps({ fetch }))).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("a body that is not JSON is malformed", async () => {
    const { fetch } = scriptedFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await askJev(STATE, deps({ fetch }))).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("a network error is a network failure", async () => {
    const { fetch } = scriptedFetch(() => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    });
    const result = await askJev(STATE, deps({ fetch }));
    expect(result).toMatchObject({ ok: false, kind: "network" });
    if (!result.ok) expect(result.detail).toContain("ECONNREFUSED");
  });

  test("a call that outlives the budget is a timeout, and is not retried", async () => {
    const { fetch, calls } = scriptedFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init.signal?.addEventListener("abort", () => reject(call.init.signal?.reason));
        }),
    );
    const result = await askJev(STATE, deps({ fetch, timeoutMs: 20 }));
    expect(result).toMatchObject({ ok: false, kind: "timeout" });
    expect(calls).toHaveLength(1);
  });
});

describe("resolveTypesafeKey — env first, then the key file", () => {
  test("an environment variable wins over the file", () => {
    const path = keyFile("TYPESAFE_API_KEY=from-file\n");
    expect(resolveTypesafeKey({ env: { TYPESAFE_API_KEY: "from-env" }, keyFile: path })).toBe("from-env");
  });

  /**
   * The push-to-talk launcher starts `bob route` with a minimal environment, which is why the
   * file is read at all rather than sourced by a shell profile.
   */
  test("reads the file when the environment has no key", () => {
    const path = keyFile("# TypeSafe, for bob route\n\nOTHER=x\nTYPESAFE_API_KEY=from-file\n");
    expect(resolveTypesafeKey({ env: {}, keyFile: path })).toBe("from-file");
  });

  test("tolerates the usual .env dressing: export, quotes, spaces", () => {
    expect(resolveTypesafeKey({ env: {}, keyFile: keyFile('export TYPESAFE_API_KEY="quoted"\n') })).toBe("quoted");
    expect(resolveTypesafeKey({ env: {}, keyFile: keyFile("  TYPESAFE_API_KEY = 'single'  \n") })).toBe("single");
  });

  test("an empty environment value does not shadow the file", () => {
    const path = keyFile("TYPESAFE_API_KEY=from-file\n");
    expect(resolveTypesafeKey({ env: { TYPESAFE_API_KEY: "  " }, keyFile: path })).toBe("from-file");
  });

  test("a commented-out key is no key", () => {
    expect(resolveTypesafeKey({ env: {}, keyFile: keyFile("# TYPESAFE_API_KEY=old\n") })).toBeNull();
  });

  test("no file is no key, not an error", () => {
    expect(resolveTypesafeKey({ env: {}, keyFile: NO_FILE })).toBeNull();
  });
});
