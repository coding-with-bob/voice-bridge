/**
 * C4 — the only module that talks to Omnigent.
 *
 * Omnigent is adopted stock (R-8): we orchestrate over it, never into it. Keeping every
 * HTTP call behind this surface means a platform change lands in one file, and the rest
 * of the bridge never learns the wire format.
 *
 * Beyond the six methods C4 names, this module also exposes `listAgents` / `listHosts`:
 * `createSession` needs them to resolve which agent and host to launch on, and `bob doctor`
 * needs them to report host-daemon health. Both are a deliberate, documented widening —
 * the invariant that matters is that no HTTP lives outside this file.
 */
import {
  parseSessionList,
  parseSessionState,
  parseTextItems,
  type PoolSession,
  type SessionState,
  type TextItem,
} from "./parse.ts";

export class OmnigentError extends Error {
  override name = "OmnigentError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface HealthReport {
  ok: boolean;
  detail: string;
}

export interface AgentSummary {
  id: string;
  name: string;
  harness: string;
}

export interface HostSummary {
  host_id: string;
  name: string;
  status: string;
}

export interface CreateSessionOptions {
  /** Absolute path the session is born in — the placement decision. */
  workspace: string;
  /** Passed through as `--permission-mode`; own-tool sessions run `bypassPermissions` per D10. */
  permissionMode: string;
  /**
   * Passed through as `--model`. Required rather than optional: omitting the flag hands the
   * choice to `~/.claude/settings.json`, and a caller that forgets gets whatever the owner
   * last set for their own terminal. Making it unforgettable is the point.
   */
  model: string;
  /** Passed through as `--effort`, and required for the same reason. */
  effort: string;
  /** The C6 convention text, injected as `--append-system-prompt`. */
  appendSystemPrompt?: string;
  title?: string;
}

/** The harness we spawn: real Claude Code in a terminal, so subscription auth is preserved. */
export const CLAUDE_NATIVE_HARNESS = "claude-native";

const DEFAULT_TIMEOUT_MS = 15_000;

/** What one page asks for. Well above the server's default 20, well inside a sane response. */
const SESSION_PAGE_SIZE = 100;

/**
 * A cap on the walk, not a horizon: a pool that never reports `has_more: false` must still
 * terminate. Raising it is a decision about how far back the router may see, so it is made
 * here rather than by whatever the pool happens to have grown to.
 */
const MAX_SESSION_PAGES = 10;

export class OmnigentClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: { baseUrl: string; fetch?: FetchLike; timeoutMs?: number }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Never throws: doctor and the router both want a report, not an exception. */
  async health(): Promise<HealthReport> {
    try {
      const payload = await this.request<{ status?: string }>("GET", "/health");
      const status = payload?.status ?? "unknown";
      return { ok: status === "ok", detail: `server reports status=${status}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The whole pool, not the first page of it.
   *
   * Omnigent pages by cursor (`after` + `has_more`) and its default page is 20 — a page
   * size that reads like a horizon. Everything downstream filters against this list: the
   * router's 14-day candidate window, and the reach-back check that a ledger hit is still
   * addressable. Taking the first page as the pool silently shortened both, and shortened
   * reach-back to nothing, since a session old enough to need reach-back is exactly one the
   * first page no longer holds. `limit` is a ceiling on what comes back, not the page size.
   */
  async listSessions(options: { includeArchived?: boolean; limit?: number } = {}): Promise<
    PoolSession[]
  > {
    const sessions: PoolSession[] = [];
    let after: string | undefined;

    for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
      const room =
        options.limit === undefined ? SESSION_PAGE_SIZE : options.limit - sessions.length;
      if (room <= 0) break;

      const query = new URLSearchParams();
      if (options.includeArchived) query.set("include_archived", "true");
      query.set("limit", String(Math.min(SESSION_PAGE_SIZE, room)));
      if (after !== undefined) query.set("after", after);

      const payload = await this.request<unknown>("GET", `/v1/sessions?${query}`);
      sessions.push(...parseSessionList(payload));

      const cursor = nextPageCursor(payload);
      // A cursor that has not moved would fetch the same page forever; the cap alone would
      // turn that into ten duplicated pages rather than a stop.
      if (cursor === null || cursor === after) break;
      after = cursor;
    }

    return sessions;
  }

  async createSession(options: CreateSessionOptions): Promise<{ id: string }> {
    const [agent, host] = await Promise.all([this.claudeNativeAgent(), this.onlineHost()]);

    const launchArgs = [
      "--permission-mode",
      options.permissionMode,
      "--model",
      options.model,
      "--effort",
      options.effort,
    ];
    if (options.appendSystemPrompt !== undefined) {
      launchArgs.push("--append-system-prompt", options.appendSystemPrompt);
    }

    const payload = await this.request<{ id?: string }>("POST", "/v1/sessions", {
      agent_id: agent.id,
      host_id: host.host_id,
      workspace: options.workspace,
      ...(options.title === undefined ? {} : { title: options.title }),
      terminal_launch_args: launchArgs,
    });

    const id = payload?.id;
    if (typeof id !== "string" || id === "") {
      throw new OmnigentError("Session creation returned no id.");
    }
    return { id };
  }

  /**
   * Returns the `pending_id` the server mints for a native-terminal message, when it gives
   * one. It is the only handle on "has this message started yet": a message to a busy
   * session queues, and the snapshot lists it under `pending_inputs` until consumption
   * drains it. A correction needs that answer before it may interrupt anything.
   */
  async postMessage(sessionId: string, text: string): Promise<{ pendingId: string | null }> {
    const payload = await this.request<{ pending_id?: unknown }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/events`,
      {
        type: "message",
        data: { role: "user", content: [{ type: "input_text", text }] },
      },
    );
    const pendingId = payload?.pending_id;
    return { pendingId: typeof pendingId === "string" && pendingId !== "" ? pendingId : null };
  }

  /**
   * Answers the `AskUserQuestion` dialog a session is parked on, keyed by question text.
   * Free text outside the offered options is accepted and reaches the model as "The user
   * answered: …" (spiked 2026-10-10). The server answers 200 even when the dialog was
   * already answered elsewhere, so a reply racing a hand-given answer is silently lost —
   * the window is the few milliseconds between reading the snapshot and this call.
   */
  async answerQuestion(
    sessionId: string,
    elicitationId: string,
    answers: Record<string, string>,
  ): Promise<void> {
    await this.request(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/elicitations/${encodeURIComponent(elicitationId)}/resolve`,
      { action: "accept", content: answers },
    );
  }

  /**
   * Preempts the running turn. Deliberately dual-path server-side: it does not enter the
   * queue, so it can cut ahead of items already waiting. It does **not** clear the queue —
   * which is why a correction must know whether its own message is running before using it.
   */
  async interrupt(sessionId: string): Promise<void> {
    await this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
      type: "interrupt",
      data: {},
    });
  }

  /**
   * Status plus the un-consumed inputs, which is all a correction needs. `include_items=false`
   * skips the transcript read — the most expensive part of a snapshot build, and nothing here
   * looks at it.
   */
  async sessionState(sessionId: string): Promise<SessionState> {
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}?include_items=false&include_liveness=true`,
    );
    return parseSessionState(payload);
  }

  /**
   * Asks the session to compact its own context.
   *
   * A first-class control event, not a message that happens to begin with a slash. The
   * server forwards it to the bound runner, which for claude-native drives a
   * delivery-verified `/compact` inject into the terminal — so Claude Code compacts the
   * context it actually holds, which is the only context that matters here. A runner that
   * cannot do it (pane not attached, host offline) answers 4xx/5xx and this throws, rather
   * than falling through to a server-side compaction of a transcript the terminal does not
   * read.
   *
   * **It returns when the request has been delivered, not when compaction has finished.**
   * Measured 2026-08-30 against a live 81%-full session: this call returned in 0.47s while
   * the pane compacted for roughly two minutes afterwards. Anything that needs to know the
   * compaction *worked* has to observe the session afterwards — see the saturation monitor.
   *
   * Ordering with a following message is safe and needs no waiting: measured in the same
   * run, a message posted 0.47s after this one was held in Claude Code's own composer queue
   * ("Press up to edit queued messages") for the whole compaction and ran to a correct
   * answer once it finished, on the compacted context (163213 → 51700 tokens).
   */
  async compactSession(sessionId: string): Promise<void> {
    await this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
      type: "compact",
    });
  }

  /** Stop, never delete: the process dies, the transcript lives, the next message revives it. */
  async stopSession(sessionId: string): Promise<void> {
    await this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
      type: "stop_session",
      data: {},
    });
  }

  /**
   * Deleting is not part of the router's vocabulary — `bob gc` stops, and removing a real
   * session stays a human act. This exists so `bob doctor` can clean up the throwaway
   * session it created itself: left behind, a smoke-test session would sit in the pool as a
   * routing candidate forever.
   */
  async deleteSession(sessionId: string): Promise<void> {
    await this.request("DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  /**
   * `order: "desc"` is what a tier-3 peek needs: the *end* of a conversation, not its
   * opening. Results are returned chronologically regardless, so callers read them the
   * way they were spoken.
   */
  async sessionItems(
    sessionId: string,
    options: { limit?: number; order?: "asc" | "desc" } = {},
  ): Promise<TextItem[]> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.order !== undefined) query.set("order", options.order);
    const suffix = query.size > 0 ? `?${query}` : "";
    const items = parseTextItems(
      await this.request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/items${suffix}`),
    );
    return options.order === "desc" ? items.reverse() : items;
  }

  async listAgents(): Promise<AgentSummary[]> {
    const payload = await this.request<{ data?: unknown[] }>("GET", "/v1/agents");
    return (payload?.data ?? [])
      .map((raw) => raw as Partial<AgentSummary>)
      .filter((agent): agent is AgentSummary => typeof agent.id === "string")
      .map((agent) => ({ id: agent.id, name: agent.name ?? "", harness: agent.harness ?? "" }));
  }

  async listHosts(): Promise<HostSummary[]> {
    const payload = await this.request<{ hosts?: unknown[] }>("GET", "/v1/hosts");
    return (payload?.hosts ?? [])
      .map((raw) => raw as Partial<HostSummary>)
      .filter((host): host is HostSummary => typeof host.host_id === "string")
      .map((host) => ({
        host_id: host.host_id,
        name: host.name ?? "",
        status: host.status ?? "unknown",
      }));
  }

  private async claudeNativeAgent(): Promise<AgentSummary> {
    const agents = await this.listAgents();
    const agent = agents.find((candidate) => candidate.harness === CLAUDE_NATIVE_HARNESS);
    if (agent === undefined) {
      throw new OmnigentError(
        `No ${CLAUDE_NATIVE_HARNESS} agent registered on the server — cannot spawn a session.`,
      );
    }
    return agent;
  }

  private async onlineHost(): Promise<HostSummary> {
    const hosts = await this.listHosts();
    const host = hosts.find((candidate) => candidate.status === "online");
    if (host === undefined) {
      throw new OmnigentError(
        "No online host: start the host daemon (`omnigent host`) before spawning sessions.",
      );
    }
    return host;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new OmnigentError(
        `${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!response.ok) {
      throw new OmnigentError(
        `${method} ${path} returned ${response.status} ${response.statusText}: ${truncate(
          await safeText(response),
        )}`,
        response.status,
      );
    }
    return (await safeJson(response)) as T;
  }
}

/**
 * Where the next page starts, or null when the walk is over. A page that claims more but
 * cannot say where it ended is treated as the end — guessing a cursor would re-read a page.
 */
function nextPageCursor(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.has_more !== true) return null;
  return typeof record.last_id === "string" && record.last_id !== "" ? record.last_id : null;
}

async function safeJson(response: Response): Promise<unknown> {
  const text = await safeText(response);
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function truncate(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
