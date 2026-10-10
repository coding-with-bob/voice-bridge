import { describe, expect, test } from "bun:test";
import { OmnigentClient, OmnigentError } from "../../src/omnigent/client.ts";

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function stubClient(routes: Record<string, unknown>, status = 200) {
  const calls: Call[] = [];
  const client = new OmnigentClient({
    baseUrl: "http://127.0.0.1:6767",
    fetch: async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
      });
      const path = new URL(url).pathname;
      const payload = routes[path] ?? routes["*"] ?? {};
      return new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, calls };
}

const agents = {
  data: [
    { id: "ag_sdk", name: "debby", harness: "claude-sdk" },
    { id: "ag_claude", name: "claude-native-ui", harness: "claude-native" },
  ],
};
const hosts = {
  hosts: [
    { host_id: "host_dead", name: "old", status: "offline" },
    { host_id: "host_live", name: "mac", status: "online" },
  ],
};

describe("health", () => {
  test("reports ok when the server answers", async () => {
    const { client } = stubClient({ "/health": { status: "ok" } });
    expect(await client.health()).toMatchObject({ ok: true });
  });

  test("reports not-ok rather than throwing when the server is unreachable", async () => {
    const client = new OmnigentClient({
      baseUrl: "http://127.0.0.1:6767",
      fetch: async () => {
        throw new Error("connection refused");
      },
    });
    const report = await client.health();
    expect(report.ok).toBe(false);
    expect(report.detail).toContain("connection refused");
  });
});

/**
 * A pool served the way the server serves it: cursor pages, `has_more`, `last_id`.
 * `stuck` reproduces a server whose cursor never advances — the loop must not ride it.
 */
function pagingClient(total: number, options: { stuck?: boolean } = {}) {
  const calls: string[] = [];
  const ids = Array.from({ length: total }, (_, index) => `conv_${index + 1}`);
  const client = new OmnigentClient({
    baseUrl: "http://127.0.0.1:6767",
    fetch: async (url) => {
      calls.push(url);
      const query = new URL(url).searchParams;
      const after = query.get("after");
      const limit = Number(query.get("limit") ?? "20");
      const start = options.stuck || after === null ? 0 : ids.indexOf(after) + 1;
      const page = ids.slice(start, start + limit);
      return new Response(
        JSON.stringify({
          object: "list",
          data: page.map((id) => ({ id, status: "idle", created_at: 1, title: id })),
          first_id: page[0] ?? null,
          last_id: page.at(-1) ?? null,
          has_more: options.stuck || start + page.length < ids.length,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  return { client, calls };
}

describe("listSessions", () => {
  test("reads the pool and parses each entry", async () => {
    const { client, calls } = stubClient({
      "/v1/sessions": { data: [{ id: "conv_1", status: "idle", created_at: 1, title: "t" }] },
    });
    const sessions = await client.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.title).toBe("t");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toContain("/v1/sessions");
  });

  test("asks for a full page rather than inheriting the server's default", async () => {
    const { client, calls } = pagingClient(10);
    await client.listSessions();
    expect(calls[0]).toContain("limit=100");
  });

  test("pages past the first page instead of taking it as the pool", async () => {
    const { client, calls } = pagingClient(250);
    const sessions = await client.listSessions();
    expect(sessions).toHaveLength(250);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("after=conv_100");
    expect(calls[2]).toContain("after=conv_200");
  });

  test("stops as soon as the server reports no more", async () => {
    const { client, calls } = pagingClient(10);
    expect(await client.listSessions()).toHaveLength(10);
    expect(calls).toHaveLength(1);
  });

  test("an explicit limit is a ceiling, not a page size", async () => {
    const { client, calls } = pagingClient(250);
    expect(await client.listSessions({ limit: 5 })).toHaveLength(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("limit=5");
  });

  test("a ceiling above one page is still filled by paging", async () => {
    const { client, calls } = pagingClient(250);
    expect(await client.listSessions({ limit: 150 })).toHaveLength(150);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("limit=50");
  });

  test("a cap bounds a pool that never says it is done", async () => {
    const { client, calls } = pagingClient(100_000);
    const sessions = await client.listSessions();
    expect(calls).toHaveLength(10);
    expect(sessions).toHaveLength(1000);
  });

  test("a cursor that does not advance ends the walk rather than looping on it", async () => {
    const { client, calls } = pagingClient(250, { stuck: true });
    await client.listSessions();
    expect(calls).toHaveLength(2);
  });

  test("carries include_archived onto every page", async () => {
    const { client, calls } = pagingClient(250);
    await client.listSessions({ includeArchived: true });
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call).toContain("include_archived=true");
  });
});

describe("createSession", () => {
  const routes = {
    "/v1/agents": agents,
    "/v1/hosts": hosts,
    "/v1/sessions": { id: "conv_new" },
  };

  test("resolves the claude-native agent and an online host by itself", async () => {
    const { client, calls } = stubClient(routes);
    const created = await client.createSession({
      workspace: "/Users/sam/dev/pipeline",
      permissionMode: "bypassPermissions",
      model: "claude-opus-5",
      effort: "high",
    });

    expect(created.id).toBe("conv_new");
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.body).toMatchObject({
      agent_id: "ag_claude",
      host_id: "host_live",
      workspace: "/Users/sam/dev/pipeline",
    });
  });

  /**
   * The model is stated on every launch, never left to the machine. Claude Code falls back
   * to whatever `~/.claude/settings.json` holds, so without this a session runs on whichever
   * model the owner last picked for their own terminal — observed 2026-08-16, when voice
   * sessions had quietly drifted onto Fable 5.
   */
  test("states the permission mode, the model and the effort on every launch", async () => {
    const { client, calls } = stubClient(routes);
    await client.createSession({
      workspace: "/tmp",
      permissionMode: "bypassPermissions",
      model: "claude-opus-5",
      effort: "high",
    });
    const post = calls.find((call) => call.method === "POST")!;
    expect((post.body as { terminal_launch_args: string[] }).terminal_launch_args).toEqual([
      "--permission-mode",
      "bypassPermissions",
      "--model",
      "claude-opus-5",
      "--effort",
      "high",
    ]);
  });

  test("appends the C6 convention as a launch arg when one is given", async () => {
    const { client, calls } = stubClient(routes);
    await client.createSession({
      workspace: "/tmp",
      permissionMode: "bypassPermissions",
      model: "claude-opus-5",
      effort: "high",
      appendSystemPrompt: "speak on finish",
    });
    const post = calls.find((call) => call.method === "POST")!;
    expect((post.body as { terminal_launch_args: string[] }).terminal_launch_args).toEqual([
      "--permission-mode",
      "bypassPermissions",
      "--model",
      "claude-opus-5",
      "--effort",
      "high",
      "--append-system-prompt",
      "speak on finish",
    ]);
  });

  test("refuses when no host is online — better a clear error than a session nowhere", async () => {
    const { client } = stubClient({
      ...routes,
      "/v1/hosts": { hosts: [{ host_id: "h", status: "offline" }] },
    });
    await expect(
      client.createSession({ workspace: "/tmp", permissionMode: "x", model: "m", effort: "high" }),
    ).rejects.toThrow(/host/i);
  });

  test("refuses when the claude-native agent is missing", async () => {
    const { client } = stubClient({ ...routes, "/v1/agents": { data: [agents.data[0]] } });
    await expect(
      client.createSession({ workspace: "/tmp", permissionMode: "x", model: "m", effort: "high" }),
    ).rejects.toThrow(/claude-native/);
  });
});

describe("postMessage and stopSession", () => {
  test("posts a user message in the event envelope", async () => {
    const { client, calls } = stubClient({ "*": { queued: true } });
    await client.postMessage("conv_1", "do the thing");
    expect(calls[0]!.url).toContain("/v1/sessions/conv_1/events");
    expect(calls[0]!.body).toEqual({
      type: "message",
      data: { role: "user", content: [{ type: "input_text", text: "do the thing" }] },
    });
  });

  test("stop is an event, not a delete — the transcript must survive", async () => {
    const { client, calls } = stubClient({ "*": { queued: false } });
    await client.stopSession("conv_1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/v1/sessions/conv_1/events");
    expect(calls[0]!.body).toEqual({ type: "stop_session", data: {} });
  });

  test("delete is a DELETE — reserved for doctor's own throwaway session", async () => {
    const { client, calls } = stubClient({ "*": { deleted: true } });
    await client.deleteSession("conv_1");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toContain("/v1/sessions/conv_1");
  });

  test("session ids are escaped into the path", async () => {
    const { client, calls } = stubClient({ "*": {} });
    await client.postMessage("../../admin", "hi");
    expect(calls[0]!.url).not.toContain("../../admin");
  });
});

describe("answerQuestion", () => {
  test("resolves the elicitation as accepted, answers keyed by question text", async () => {
    const { client, calls } = stubClient({ "*": { queued: false } });
    await client.answerQuestion("conv_1", "elicit_abc", { "Which color?": "purple" });
    expect(calls[0]!.method).toBe("POST");
    expect(new URL(calls[0]!.url).pathname).toBe("/v1/sessions/conv_1/elicitations/elicit_abc/resolve");
    expect(calls[0]!.body).toEqual({ action: "accept", content: { "Which color?": "purple" } });
  });

  test("both ids are escaped into the path", async () => {
    const { client, calls } = stubClient({ "*": {} });
    await client.answerQuestion("../a", "../b", { q: "a" });
    expect(calls[0]!.url).not.toContain("../");
  });
});

describe("compactSession", () => {
  test("compaction is a control event, not a message that happens to start with a slash", async () => {
    const { client, calls } = stubClient({ "*": { queued: false } });
    await client.compactSession("conv_1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/v1/sessions/conv_1/events");
    expect(calls[0]!.body).toEqual({ type: "compact" });
  });

  test("it carries no data envelope — the control has no payload", async () => {
    const { client, calls } = stubClient({ "*": { queued: false } });
    await client.compactSession("conv_1");
    expect(calls[0]!.body).not.toHaveProperty("data");
  });

  test("a refused compaction is an error, never a silent no-op", async () => {
    // The server answers 503 when the pane is not attached, or when the runner is offline
    // and the session cannot be woken. Compaction that did not happen must not read as
    // compaction that did — the queued request would then land on the same full context.
    const { client } = stubClient({ "*": { error: "runner_unavailable" } }, 503);
    expect(client.compactSession("conv_1")).rejects.toThrow(OmnigentError);
  });

  test("session ids are escaped into the path", async () => {
    const { client, calls } = stubClient({ "*": { queued: false } });
    await client.compactSession("../../admin");
    expect(calls[0]!.url).not.toContain("../../admin");
  });
});

describe("errors", () => {
  test("a non-2xx response becomes a typed error carrying the status", async () => {
    const { client } = stubClient({ "*": { detail: "nope" } }, 404);
    const failure = client.listSessions();
    await expect(failure).rejects.toThrow(OmnigentError);
    await expect(failure).rejects.toThrow(/404/);
  });

  test("a transport failure is wrapped, not leaked raw", async () => {
    const client = new OmnigentClient({
      baseUrl: "http://127.0.0.1:6767",
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(client.listSessions()).rejects.toThrow(OmnigentError);
  });
});
