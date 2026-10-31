/**
 * The routing regression table — the durable artifact of M4.
 *
 * Each row is a whole world: a pool state, a spoken ledger, an utterance, and the **full**
 * set of invariants the outcome must satisfy — not merely which action came back, but which
 * session or directory it landed on and which flags were raised. An assertion that only
 * checks the action passes for all the wrong reasons.
 *
 * The table runs two ways. Against a **mocked** model it exercises the orchestration: the
 * re-ask rounds, the executability gate, the flags, the fallback. Against the **real** model
 * (`BOB_ROUTING_LIVE=1`) it exercises the routing itself — whether the prompt, as written,
 * actually makes a capable model choose the right target.
 *
 * When routing goes wrong in real use, the fix starts here: the misroute becomes a new row
 * first, the change second.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route, type RouteDeps, type RouteResult } from "../../src/router/route.ts";
import { claudeCliCall } from "../../src/router/model.ts";
import { pathsFor } from "../../src/config/load.ts";
import { DEFAULT_CONFIG } from "../../src/contracts/config.ts";
import type { PoolSession } from "../../src/omnigent/parse.ts";
import type { SpokenLogEntry } from "../../src/contracts/spoken-log.ts";
import type { DecisionLogEntry } from "../../src/contracts/decision.ts";
import { OmnigentError, type CreateSessionOptions } from "../../src/omnigent/client.ts";
import type { CompactWatchInput } from "../../src/router/compact-watch.ts";
import type { Fill } from "../../src/router/saturation.ts";
import type { JevResult } from "../../src/router/quick/jev.ts";
import type { QuickScores } from "../../src/contracts/quick-answer.ts";

/**
 * The placement vocabulary the rows route against.
 *
 * The executability gate refuses a cwd that does not exist, so a placement row collapses to
 * clarify unless the directory is really there. It is still checked against real directories
 * — but they are the suite's own, created by `setupProjectDirs` under a throwaway root,
 * rather than whatever the machine running the tests happens to keep in `~/dev`.
 */
export const PROJECTS_ROOT = mkdtempSync(join(tmpdir(), "bob-projects-"));
export const PROJECT_DIRS = ["website", "pipeline", "notes", "mac-setup"];

/** Creates the fixture projects the placement rows name. Call once, before the rows run. */
export function setupProjectDirs(): void {
  for (const name of PROJECT_DIRS) mkdirSync(join(PROJECTS_ROOT, name), { recursive: true });
}

/** Removes the throwaway projects root, fixtures and all. */
export function cleanupProjectDirs(): void {
  rmSync(PROJECTS_ROOT, { recursive: true, force: true });
}

export interface RoutingExpectation {
  action: "continue" | "new" | "clarify" | "undo" | "answer";
  session_id?: string;
  /** The session a compaction was asked for before the dispatch, or null for none. */
  compacted?: string | null;
  /** Asserted when set: the band, the branch taken, and the one rejected. */
  saturation?: {
    band?: "soft" | "hard";
    outcome?: "diverted-to-new" | "compacted-then-continued" | "clarified" | "unchanged";
    rejected?: { action: "continue" | "new"; session_id?: string; cwd?: string };
  };
  /** Whether the detached compaction watch was asked to start. */
  watched?: boolean;
  /**
   * The classification the model must reach. Asserted live only: mocked rows script the
   * answer, so checking it there would be checking our own fixture.
   */
  request_kind?: "invocation" | "follow-up";
  /**
   * Written as `HOME_DIR` or a join onto `PROJECTS_ROOT` and expanded before the comparison,
   * so rows stay readable however the throwaway roots of a given run are named.
   */
  cwd?: string;
  reachback?: boolean;
  /**
   * Asserted in both modes when set. A clarify row that expects `fallback: false` demands
   * the model's own question, spoken for the reason the model chose — not the deterministic
   * shrug the contract falls back to when the rounds run out.
   */
  fallback?: boolean;
  /** The model the session is actually born on — config default when the row expects none. */
  model?: string;
  /** Words the request must not still carry: naming a model is not part of the work. */
  requestExcludes?: string[];
  /** The decision-log ts of the dispatch the correction must resolve to. */
  corrects?: string;
  /** The actual destination message must carry this image marker, not merely the request text. */
  image_change_count?: number;
  /**
   * The quick path's record, asserted whole when set: how it ran, and — on a routed row —
   * that it was abandoned and why. `null` asserts the quick path left no record at all.
   */
  quick?: { via: "keyword" | "jev"; outcome?: "routed"; reason?: string } | null;
  /** Whether the classifier and the answerer were asked at all. */
  jevAsked?: boolean;
  answererAsked?: boolean;
  /** What was said out loud, exactly. */
  spoken?: string;
}

export interface RoutingCase {
  name: string;
  sessions: PoolSession[];
  spoken?: SpokenLogEntry[];
  /** Prior dispatches, so a row can be about correcting one of them. */
  decisions?: DecisionLogEntry[];
  utterance: string;
  /** Scripted model answers for mocked mode, consumed one per round. */
  scripted: unknown[];
  expect: RoutingExpectation;
  /** Flags asserted only in mocked mode, where the round structure is deterministic. */
  mockExpect?: { peeked?: boolean; fallback?: boolean };
  /** Rows exercising machinery a real model cannot be asked to produce on demand. */
  mockOnly?: boolean;
  /**
   * How full each session is, by id. Declared rather than staged on disk: the fill reader
   * has its own suite, and a row here is about what the ladder does with a reading.
   */
  fill?: Record<string, Fill>;
  /** The pool refuses the compaction — the branch where the request must not be delivered. */
  compactFails?: boolean;
  /** The target's runner is offline, so a compaction would be a no-op the API still blesses. */
  asleep?: boolean;
  /**
   * The quick path, mocked: what the classifier returns and what the answerer replies. Absent
   * means the quick path is not wired at all, which is every row written before it existed.
   */
  quick?: { jev: JevResult; answer: string };
}

const NOW = new Date("2026-08-15T12:00:00.000Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const minutesAgo = (minutes: number) => nowSeconds - minutes * 60;
const daysAgo = (days: number) => nowSeconds - days * 86_400;

function session(overrides: Partial<PoolSession> & { id: string }): PoolSession {
  return {
    title: null,
    workspace: null,
    status: "idle",
    agent_name: "claude-native-ui",
    created_at: daysAgo(1),
    updated_at: daysAgo(1),
    archived: false,
    host_id: "h1",
    pending_elicitations: 0,
    external_session_id: null,
    context_tokens: null,
    context_window: null,
    ...overrides,
  };
}

function spoke(session_id: string, text: string, at: number): SpokenLogEntry {
  return {
    ts: new Date(at * 1000).toISOString(),
    session_id,
    text,
    voice: "Samantha",
    engine: "say",
  };
}

const subtitleSession = session({
  id: "sess-subtitles",
  title: "subtitle timing pass",
  workspace: join(PROJECTS_ROOT, "website"),
  updated_at: minutesAgo(4),
});

const invoiceSession = session({
  id: "sess-invoices",
  title: "invoice export",
  workspace: join(PROJECTS_ROOT, "pipeline"),
  updated_at: daysAgo(3),
});

/** A recurring-workflow session — the shape the saturation guard exists for. */
const fetchSession = session({
  id: "sess-fetch",
  title: "Run fetch episodes workflow",
  workspace: join(PROJECTS_ROOT, "pipeline"),
  updated_at: minutesAgo(3),
});

/** Saturated, but living outside the placement vocabulary, so it cannot be diverted. */
const strandedSession = session({
  id: "sess-stranded",
  title: "Nightly export",
  workspace: "/var/tmp/not-a-project",
  updated_at: minutesAgo(5),
});

/** A fill a row declares outright; an ordinary window so the ratio reads plainly. */
const fillOf = (ratio: number): Fill => ({
  tokens: Math.round(ratio * 200_000),
  window: 200_000,
  ratio,
  source: "pool",
});

/**
 * The dispatch the reaction row corrects: an invocation the ladder moved off a full session.
 * Its saturation block still carries the rejected branch, which is the whole point — "ne,
 * inkabb a regiben" resolves to an address rather than to a fresh negotiation.
 */
const divertedDispatch: DecisionLogEntry = {
  ts: new Date(minutesAgo(2) * 1000).toISOString(),
  utterance: "run the fetch episodes workflow again",
  context_digest: "1 candidate",
  decision: {
    action: "new",
    cwd: join(PROJECTS_ROOT, "pipeline"),
    request: "run the fetch episodes workflow again",
    ack: "\u00daj session: pipeline.",
  },
  latency_ms: 900,
  model: "claude-opus-5",
  target_session_id: "conv_created",
  executed: true,
  saturation: {
    session_id: "sess-fetch",
    tokens: 160_000,
    window: 200_000,
    ratio: 0.8,
    source: "pool",
    band: "hard",
    outcome: "diverted-to-new",
    rejected: {
      action: "continue",
      session_id: "sess-fetch",
      spoken: "continue in the session that was already full",
    },
  },
  reachback: false,
  peeked: false,
  fallback: false,
};


/** A clean factual question as the classifier scores one: every veto low, answerable high. */
const QUICK_SCORES: QuickScores = {
  continues_listed: 0.1,
  depends_on_prior: 0.1,
  needs_capability: 0.1,
  about_own_setup: 0.1,
  is_work_instruction: 0.1,
  is_social_act: 0.0,
  wants_long_answer: 0.1,
  general_knowledge_answerable: 0.9,
};
const QUICK_PASS: JevResult = { ok: true, scores: QUICK_SCORES, usage: null, latency_ms: 190 };

/** A request the permission guard held back three minutes ago, still waiting on its answer. */
const quickPark: DecisionLogEntry = {
  ts: new Date(minutesAgo(3) * 1000).toISOString(),
  utterance: "re-run the subtitle export",
  context_digest: "1 candidates",
  decision: { action: "clarify", question: "That session waits for approvals. New session, or at the computer?" },
  decision_as_routed: {
    action: "continue",
    session_id: "sess-subtitles",
    request: "Re-run the subtitle export",
    ack: "Sent.",
    request_kind: "invocation",
  },
  permission_guard: { session_id: "sess-subtitles", outcome: "parked" },
  latency_ms: 900,
  model: "claude-opus-5",
  target_session_id: null,
  executed: false,
  reachback: false,
  peeked: false,
  fallback: false,
};

export const ROUTING_TABLE: RoutingCase[] = [
  {
    name: "follow-up continues the most recent interaction",
    sessions: [subtitleSession, invoiceSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(4))],
    utterance: "and do the other one too",
    scripted: [
      { action: "continue", session_id: "sess-subtitles", request: "and do the other one too", ack: "ok" },
    ],
    expect: { action: "continue", session_id: "sess-subtitles" },
  },
  {
    // Regression (2026-08-15, first real use): went to the torrent session under the old
    // follow-up wording — deixis to the room read as deixis to the conversation. The old
    // prompt misrouted 3/3 in replay; an unconstrained model 0/3.
    name: "deixis to the room is not a follow-up — a new subject goes home",
    sessions: [
      session({
        id: "sess-tv",
        title: "sorozat letöltés",
        workspace: join(PROJECTS_ROOT, "tvtime-migration"),
        updated_at: minutesAgo(2),
      }),
    ],
    spoken: [spoke("sess-tv", "A Star Trek rész letöltése kész, magyar szinkronnal.", minutesAgo(2))],
    utterance: "Ez az itt mellettem a vendégem. Neki köszönj!",
    scripted: [
      {
        action: "new",
        cwd: "HOME_DIR",
        request: "Köszönj a mellettem álló vendégemnek!",
        ack: "Köszönök neki.",
      },
    ],
    expect: { action: "new", cwd: "HOME_DIR" },
  },
  {
    // Regression (2026-08-25, real use): "Monologue doesn't start at login" had just been
    // fixed and spoken about, and one minute later "I have the same login start issue with
    // another application called Divvy" opened a NEW session in the same project. "same" and
    // "another" mean nothing except relative to that exchange — they are the reference back —
    // but the router read a second application as a subject of its own and fell out of
    // FOLLOW-UP, then out of CONTENT MATCH because the session was about Monologue, not Divvy.
    // The warm context (which mechanism, which registry, which conventions) was rebuilt from
    // scratch in the new session. The distractor pool matters: with the login-item session as
    // the only candidate the misroute did not reproduce; the real pool had nineteen.
    name: "a new instance of the problem just solved is a follow-up — 'another' points back",
    sessions: [
      session({
        id: "sess-login-items",
        // Untitled on purpose: the session was minutes old and titling had not caught up —
        // the router only had the workspace and the spoken tail to recognise it by.
        title: null,
        workspace: join(PROJECTS_ROOT, "mac-setup"),
        updated_at: minutesAgo(1),
      }),
      subtitleSession,
      invoiceSession,
      session({ id: "sess-calendar", title: "calendar tidy-up", updated_at: minutesAgo(90) }),
    ],
    spoken: [
      spoke("sess-login-items", "Megvan a hiba és javítva van.", minutesAgo(2)),
      spoke(
        "sess-login-items",
        "Most felvettem a Monologue-ot a bejelentkezési elemek közé, tehát a következő újraindítástól magától elindul.",
        minutesAgo(1),
      ),
      spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(240)),
      spoke("sess-calendar", "Calendar is tidy.", minutesAgo(90)),
    ],
    utterance:
      "So I have the same login start issue with another application called Divvy. This is an app that I use for resizing my windows",
    scripted: [
      {
        action: "continue",
        session_id: "sess-login-items",
        request:
          "I have the same login start issue with another application called Divvy — the app I use for resizing my windows",
        ack: "ok",
      },
    ],
    expect: { action: "continue", session_id: "sess-login-items" },
  },
  {
    // Regression (2026-08-25, the same incident's first half): the follow-up arrived cut in
    // two — "And I have the same" — and was rightly clarified ("the same what?"). The answer
    // was then routed as if it stood alone, which it cannot: alone it names an app and says
    // nothing about login items. The fragment that provoked the clarify was an in-window
    // follow-up to the session that had just spoken; its completion inherits that. Between
    // the clarify and the answer sat a second clarified utterance — pure dictation noise —
    // exactly as in the incident: the linkage has to reach past it, not just to the
    // immediately preceding exchange.
    name: "the answer to a clarify is routed with the fragment it completes, not alone",
    sessions: [
      session({
        id: "sess-login-items",
        // Untitled, as in the incident: minutes old, titling not yet caught up.
        title: null,
        workspace: join(PROJECTS_ROOT, "mac-setup"),
        updated_at: minutesAgo(2),
      }),
      subtitleSession,
      invoiceSession,
      session({ id: "sess-calendar", title: "calendar tidy-up", updated_at: minutesAgo(90) }),
    ],
    spoken: [
      spoke("sess-login-items", "Megvan a hiba és javítva van.", minutesAgo(3)),
      spoke(
        "sess-login-items",
        "Most felvettem a Monologue-ot a bejelentkezési elemek közé, tehát a következő újraindítástól magától elindul.",
        minutesAgo(2),
      ),
      spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(240)),
      spoke("sess-calendar", "Calendar is tidy.", minutesAgo(90)),
    ],
    decisions: [
      {
        ts: new Date(minutesAgo(4) * 1000).toISOString(),
        utterance:
          "Monologue, my dictation app, doesn't start when I log in. Check the mac-setup configuration",
        context_digest: "1 candidate",
        decision: {
          action: "new",
          cwd: join(PROJECTS_ROOT, "mac-setup"),
          request:
            "Monologue, my dictation app, doesn't start when I log in. Check the mac-setup configuration",
          ack: "New session: mac-setup.",
        },
        latency_ms: 1200,
        model: "claude-opus-5",
        target_session_id: "sess-login-items",
        executed: true,
        pending_id: "pending_monologue",
        reachback: false,
        peeked: false,
        fallback: false,
      },
      {
        ts: new Date(minutesAgo(2) * 1000).toISOString(),
        utterance: "And I have the same",
        context_digest: "4 candidates",
        decision: {
          action: "clarify",
          question: "Sorry, I didn't catch the end of that — the same what?",
        },
        latency_ms: 1100,
        model: "claude-opus-5",
        target_session_id: null,
        executed: false,
        pending_id: null,
        reachback: false,
        peeked: false,
        fallback: false,
      },
      {
        ts: new Date(minutesAgo(1) * 1000).toISOString(),
        utterance: "So the main idea of the song should be a matter of intention or",
        context_digest: "4 candidates",
        decision: {
          action: "clarify",
          question: "Sorry, I lost you there — what should the song be about, and where does this belong?",
        },
        latency_ms: 1050,
        model: "claude-opus-5",
        target_session_id: null,
        executed: false,
        pending_id: null,
        reachback: false,
        peeked: false,
        fallback: false,
      },
    ],
    utterance: "With Divvy, the app that I use for resizing my windows",
    scripted: [
      {
        action: "continue",
        session_id: "sess-login-items",
        request: "And I have the same with Divvy, the app that I use for resizing my windows",
        ack: "ok",
      },
    ],
    expect: { action: "continue", session_id: "sess-login-items" },
  },
  {
    name: "content match wakes a sleeping session over a fresher unrelated one",
    sessions: [
      session({ id: "sess-fresh", title: "calendar tidy-up", updated_at: minutesAgo(2) }),
      session({
        id: "sess-invoices",
        title: "invoice export",
        workspace: join(PROJECTS_ROOT, "pipeline"),
        updated_at: daysAgo(6),
      }),
    ],
    spoken: [
      spoke("sess-fresh", "Calendar is tidy.", minutesAgo(2)),
      spoke("sess-invoices", "The invoice export finished.", daysAgo(6)),
    ],
    utterance: "did the invoice export include the November numbers?",
    scripted: [
      { action: "continue", session_id: "sess-invoices", request: "did the invoice export include the November numbers?", ack: "ok" },
    ],
    expect: { action: "continue", session_id: "sess-invoices" },
  },
  {
    name: "a named project starts a session in that directory",
    sessions: [],
    utterance: "in pipeline, list the documents in the docs folder",
    scripted: [
      { action: "new", cwd: join(PROJECTS_ROOT, "pipeline"), request: "list the documents in the docs folder", ack: "ok" },
    ],
    expect: { action: "new", cwd: join(PROJECTS_ROOT, "pipeline") },
  },
  {
    // Free speech, no prefix convention: the model is named mid-sentence like any other
    // aside, and the ack is what catches a misread. The naming must not survive into the
    // request — the session is told what to do, never what to run on.
    name: "a model named in the utterance is honoured and stripped from the request",
    sessions: [],
    utterance: "in pipeline, csináld Fable-lel: listázd a docs mappa fájljait",
    scripted: [
      {
        action: "new",
        cwd: join(PROJECTS_ROOT, "pipeline"),
        request: "listázd a docs mappa fájljait",
        ack: "Új session Fable-lel: pipeline.",
        model: "claude-fable-5",
      },
    ],
    expect: {
      action: "new",
      cwd: join(PROJECTS_ROOT, "pipeline"),
      model: "claude-fable-5",
      requestExcludes: ["Fable", "fable"],
    },
  },
  {
    // A correction has the *form* of a follow-up and the opposite meaning. Untreated, the fix
    // is delivered to the session that received the mistake — which is why CORRECTION is the
    // first thing the recipe considers, ahead of FOLLOW-UP.
    name: "a correction is not a follow-up — it goes where the mistake should have gone",
    sessions: [subtitleSession, invoiceSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(3))],
    decisions: [
      {
        ts: new Date(minutesAgo(2) * 1000).toISOString(),
        utterance: "did the invoice export include the November numbers?",
        context_digest: "2 candidates",
        decision: {
          action: "continue",
          session_id: "sess-subtitles",
          request: "did the invoice export include the November numbers?",
          ack: "Beküldve a subtitle sessionnek.",
        },
        latency_ms: 1200,
        model: "claude-opus-5",
        target_session_id: "sess-subtitles",
        executed: true,
        pending_id: "pending_mistake",
        reachback: false,
        peeked: false,
        fallback: false,
      },
    ],
    utterance: "nem, ez rossz volt, ez az invoice exportos sessionbe tartozott",
    scripted: [
      {
        action: "continue",
        session_id: "sess-invoices",
        request: "did the invoice export include the November numbers?",
        ack: "Beküldve az invoice export sessionnek.",
        corrects: "x1",
      },
    ],
    // The assertion is on the durable identity — the ts of the seeded mistake — not on
    // whatever per-invocation id the model used to name it.
    expect: {
      action: "continue",
      session_id: "sess-invoices",
      corrects: new Date(minutesAgo(2) * 1000).toISOString(),
    },
  },
  {
    // The case the semantic identification exists for: a good request arrived BETWEEN the
    // mistake and the correction. Positional "last dispatch" would undo the good one; the
    // correction names the older exchange instead, and the newer dispatch is untouched.
    name: "a correction reaches past a newer good dispatch to the exchange it names",
    sessions: [subtitleSession, invoiceSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(6))],
    decisions: [
      {
        ts: new Date(minutesAgo(5) * 1000).toISOString(),
        utterance: "did the invoice export include the November numbers?",
        context_digest: "2 candidates",
        decision: {
          action: "continue",
          session_id: "sess-subtitles",
          request: "did the invoice export include the November numbers?",
          ack: "Beküldve a subtitle sessionnek.",
        },
        latency_ms: 1200,
        model: "claude-opus-5",
        target_session_id: "sess-subtitles",
        executed: true,
        pending_id: "pending_mistake",
        reachback: false,
        peeked: false,
        fallback: false,
      },
      {
        ts: new Date(minutesAgo(2) * 1000).toISOString(),
        utterance: "shift the subtitles by two seconds",
        context_digest: "2 candidates",
        decision: {
          action: "continue",
          session_id: "sess-subtitles",
          request: "shift the subtitles by two seconds",
          ack: "Beküldve a subtitle sessionnek.",
        },
        latency_ms: 1100,
        model: "claude-opus-5",
        target_session_id: "sess-subtitles",
        executed: true,
        pending_id: "pending_good",
        reachback: false,
        peeked: false,
        fallback: false,
      },
    ],
    utterance:
      "nem, az invoice exportos kérdést rossz helyre küldted, az az invoice export sessionbe tartozott",
    scripted: [
      {
        action: "continue",
        session_id: "sess-invoices",
        request: "did the invoice export include the November numbers?",
        ack: "Beküldve az invoice export sessionnek.",
        corrects: "x1",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-invoices",
      corrects: new Date(minutesAgo(5) * 1000).toISOString(),
    },
  },
  {
    // Regression (2026-08-17, first microphone trial): this utterance — verbatim, Scribe's
    // mishearing included — was routed as a follow-up and delivered as a polite "stop"
    // message that queued behind the very task it meant to stop. The recipe only knew
    // wrong-address corrections; a *withdrawal* ("I no longer need it") claims no wrong
    // address, so it fell through. The person had to claim a misroute that never happened
    // to get the interrupt. Withdrawal is now correction vocabulary.
    name: "a withdrawal is a correction, not a message to the session it would stop",
    sessions: [
      session({
        id: "sess-youtube",
        title: "YouTube összefoglaló",
        status: "running",
        updated_at: minutesAgo(1),
      }),
    ],
    decisions: [
      {
        ts: new Date(minutesAgo(1) * 1000).toISOString(),
        utterance: "Van a vágólapon egy YouTube link. Olvasd ki, és készíts összefoglalót",
        context_digest: "1 candidate",
        decision: {
          action: "new",
          cwd: "HOME_DIR",
          request: "Olvasd ki a vágólapról a YouTube linket, és készíts róla összefoglalót",
          ack: "Új session: home.",
        },
        latency_ms: 1300,
        model: "claude-opus-5",
        target_session_id: "sess-youtube",
        executed: true,
        pending_id: "pending_youtube",
        reachback: false,
        peeked: false,
        fallback: false,
      },
    ],
    utterance: "Megjöttem, hogy erre még nincs szükségem. Hagyd az előző feladatot",
    scripted: [{ action: "undo", corrects: "x1", ack: "Rendben." }],
    expect: { action: "undo", corrects: new Date(minutesAgo(1) * 1000).toISOString() },
  },
  {
    // The same guard every other address gets: an exchange id nobody offered never reaches
    // the repair. mockOnly — a real model cannot be asked to hallucinate on demand.
    name: "a correction naming an exchange nobody offered becomes a spoken question",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(3))],
    decisions: [
      {
        ts: new Date(minutesAgo(2) * 1000).toISOString(),
        utterance: "fix the timing",
        context_digest: "1 candidate",
        decision: {
          action: "continue",
          session_id: "sess-subtitles",
          request: "fix the timing",
          ack: "ok",
        },
        latency_ms: 1000,
        model: "claude-opus-5",
        target_session_id: "sess-subtitles",
        executed: true,
        reachback: false,
        peeked: false,
        fallback: false,
      },
    ],
    utterance: "nem, ez rossz volt",
    scripted: [
      {
        action: "undo",
        corrects: "x9",
        ack: "Visszavonom.",
      },
    ],
    expect: { action: "clarify" },
    mockExpect: { fallback: true },
    mockOnly: true,
  },
  {
    name: "a request belonging to no project is born at home",
    sessions: [],
    utterance: "what is on my calendar for tomorrow?",
    scripted: [
      { action: "new", cwd: "HOME_DIR", request: "what is on my calendar for tomorrow?", ack: "ok" },
    ],
    expect: { action: "new", cwd: "HOME_DIR" },
  },
  {
    name: "answering a visual routing clarification carries the original clipboard image",
    sessions: [],
    decisions: [{
      ts: new Date(NOW.getTime() - 60_000).toISOString(),
      utterance: "So please, read this text, what you find on the image",
      context_digest: "0 candidates",
      decision: { action: "clarify", question: "Which session should receive the text in the image, or should I start a new one?" },
      visual: {
        change_count: 4242,
        origin_ts: new Date(NOW.getTime() - 60_000).toISOString(),
      },
      latency_ms: 100,
      model: "claude-opus-5",
      target_session_id: null,
      executed: false,
      reachback: false,
      peeked: false,
      fallback: false,
    }],
    utterance: "indíts újat",
    scripted: [{
      action: "new", cwd: "HOME_DIR", request: "Read this text in the image",
      ack: "Új session: bob.", resolves_visual: true,
    }],
    expect: { action: "new", cwd: "HOME_DIR", image_change_count: 4242 },
  },
  {
    name: "an utterance that addresses nothing gets a spoken question",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", daysAgo(2))],
    utterance: "do the thing with the stuff from before",
    scripted: [{ action: "clarify", question: "Melyikre gondolsz?" }],
    expect: { action: "clarify" },
  },
  {
    // Regression (2026-08-27, real use): "do you remember the Faraday cage discussion?"
    // ended in the deterministic fallback. The immediate cause was the truncated pool
    // discarding the lookup's hits (fixed in c3d748e), but the shape it exposed is general:
    // after a lookup that finds nothing the re-ask was byte-identical to the first round, so
    // the model's only remaining move was a second lookup — which the contract refuses. A
    // genuine miss must be said to the model, and the decision it then owes is an honest
    // question in its own words: for "do you remember", a fresh session that remembers
    // nothing is no answer, and neither is the generic fallback shrug.
    name: "a reach-back that finds nothing becomes an honest question, not a fallback",
    sessions: [
      session({ id: "sess-fresh", title: "calendar tidy-up", updated_at: minutesAgo(5) }),
    ],
    spoken: [spoke("sess-fresh", "Calendar is tidy.", minutesAgo(5))],
    utterance:
      "We had a discussion about the Faraday cage a while ago. Do you remember that discussion?",
    scripted: [
      { action: "lookup_ledger", query: "Faraday cage" },
      {
        action: "clarify",
        question: "I can't find a Faraday cage discussion in what I've spoken — where did we have it?",
      },
    ],
    expect: { action: "clarify", fallback: false },
  },
  {
    name: "a ledger reach-back reaches a session the window had hidden",
    sessions: [
      session({ id: "sess-fresh", title: "calendar tidy-up", updated_at: minutesAgo(5) }),
      session({
        id: "sess-july",
        title: "conference badge printing",
        workspace: join(PROJECTS_ROOT, "website"),
        updated_at: daysAgo(38),
        created_at: daysAgo(39),
      }),
    ],
    spoken: [
      spoke("sess-fresh", "Calendar is tidy.", minutesAgo(5)),
      spoke("sess-july", "The conference badge printing is sorted, four hundred badges.", daysAgo(38)),
    ],
    utterance: "back in July we sorted the conference badge printing — how many badges was it?",
    scripted: [
      { action: "lookup_ledger", query: "badge printing" },
      { action: "continue", session_id: "sess-july", request: "how many badges was it?", ack: "ok" },
    ],
    expect: { action: "continue", session_id: "sess-july", reachback: true },
  },
  {
    name: "being torn buys exactly one peek, then a decision",
    sessions: [
      session({ id: "sess-a", title: "subtitle timing", updated_at: minutesAgo(30) }),
      session({ id: "sess-b", title: "subtitle styling", updated_at: minutesAgo(20) }),
    ],
    utterance: "the subtitle one — is it finished?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-a",
        request: "is it finished?",
        ack: "ok",
        candidates: [
          { session_id: "sess-a", reason: "timing" },
          { session_id: "sess-b", reason: "styling" },
        ],
      },
      { action: "continue", session_id: "sess-b", request: "is it finished?", ack: "ok" },
    ],
    expect: { action: "continue", session_id: "sess-b" },
    mockExpect: { peeked: true },
    mockOnly: true,
  },
  {
    name: "a hallucinated session id never reaches the pool",
    sessions: [subtitleSession],
    utterance: "carry on with that",
    scripted: [{ action: "continue", session_id: "conv_does_not_exist", request: "carry on", ack: "ok" }],
    expect: { action: "clarify" },
    mockExpect: { fallback: true },
    mockOnly: true,
  },
  {
    name: "a placement path that does not exist never creates a session",
    sessions: [],
    utterance: "in the imaginary project, do something",
    scripted: [
      { action: "new", cwd: join(PROJECTS_ROOT, "no-such-project-anywhere"), request: "do something", ack: "ok" },
    ],
    expect: { action: "clarify" },
    mockExpect: { fallback: true },
    mockOnly: true,
  },
  {
    name: "output that is not JSON becomes a spoken question, not a crash",
    sessions: [subtitleSession],
    utterance: "carry on with that",
    scripted: ["I think you probably mean the subtitles?"],
    expect: { action: "clarify" },
    mockExpect: { fallback: true },
    mockOnly: true,
  },

  // ── Context saturation ───────────────────────────────────────────────────────
  //
  // The session that motivated this died at 174542/200000 on 2026-08-30, running a recurring
  // workflow that had been continued into one context for days. Each row declares its fill
  // directly: the reader has its own suite, these are about what the ladder does with it.

  {
    name: "saturation: a session with room routes exactly as it did before",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.59) },
    utterance: "run the fetch episodes workflow again",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "run the fetch episodes workflow again",
        ack: "Bek\u00fcldve.",
        request_kind: "invocation",
      },
    ],
    expect: { action: "continue", session_id: "sess-fetch", compacted: null, watched: false },
    mockOnly: true,
  },
  {
    name: "saturation: at the soft threshold an invocation is born in a fresh session",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.6) },
    utterance: "run the fetch episodes workflow again",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "run the fetch episodes workflow again",
        ack: "Bek\u00fcldve.",
        request_kind: "invocation",
      },
    ],
    expect: {
      action: "new",
      cwd: join(PROJECTS_ROOT, "pipeline"),
      compacted: null,
      watched: false,
      saturation: {
        band: "soft",
        outcome: "diverted-to-new",
        rejected: { action: "continue", session_id: "sess-fetch" },
      },
    },
    mockOnly: true,
  },
  {
    name: "saturation: one point below the soft threshold it is not diverted",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.59) },
    utterance: "run the fetch episodes workflow again",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "run the fetch episodes workflow again",
        ack: "Bek\u00fcldve.",
        request_kind: "invocation",
      },
    ],
    expect: { action: "continue", session_id: "sess-fetch" },
    mockOnly: true,
  },
  {
    name: "saturation: a follow-up on a softly full session is delivered untouched",
    // The key negative. The ladder exists to move requests off full sessions; here moving
    // one would answer the wrong question in the wrong conversation.
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.7) },
    spoken: [spoke("sess-fetch", "Fetched 12 episodes.", minutesAgo(3))],
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-fetch",
      compacted: null,
      watched: false,
      saturation: { band: "soft", outcome: "unchanged" },
    },
    mockOnly: true,
  },
  {
    name: "saturation: at the hard threshold a follow-up is compacted, then delivered",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.75) },
    spoken: [spoke("sess-fetch", "Fetched 12 episodes.", minutesAgo(3))],
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-fetch",
      compacted: "sess-fetch",
      watched: true,
      saturation: {
        band: "hard",
        outcome: "compacted-then-continued",
        rejected: { action: "new", cwd: join(PROJECTS_ROOT, "pipeline") },
      },
    },
    mockOnly: true,
  },
  {
    name: "saturation: one point below the hard threshold nothing is compacted",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.74) },
    spoken: [spoke("sess-fetch", "Fetched 12 episodes.", minutesAgo(3))],
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: { action: "continue", session_id: "sess-fetch", compacted: null },
    mockOnly: true,
  },
  {
    name: "saturation: an unclassified request on a full session is compacted, not moved",
    // Absent means follow-up: being wrong that way costs a pause, the other way costs an
    // answer to a question nobody asked.
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.85) },
    utterance: "and the subtitles too",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "and the subtitles too",
        ack: "Bek\u00fcldve.",
      },
    ],
    expect: { action: "continue", session_id: "sess-fetch", compacted: "sess-fetch" },
    mockOnly: true,
  },
  {
    name: "saturation: a refused compaction never delivers the request to the full session",
    // It would otherwise land on exactly the context the compaction was meant to make room
    // in \u2014 which is how the session this guard was built for died.
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.85) },
    compactFails: true,
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: {
      action: "clarify",
      compacted: "sess-fetch",
      watched: false,
      saturation: {
        band: "hard",
        outcome: "clarified",
        rejected: { action: "new", cwd: join(PROJECTS_ROOT, "pipeline") },
      },
    },
    mockExpect: { fallback: true },
    mockOnly: true,
  },
  {
    name: "saturation: a session outside the offered placements is compacted, not diverted",
    // Placement is bounded to a project directory or home. An invocation on a saturated
    // session living elsewhere cannot be moved, so it takes the branch that still lands.
    sessions: [strandedSession],
    fill: { "sess-stranded": fillOf(0.8) },
    utterance: "run the export again",
    scripted: [
      {
        action: "continue",
        session_id: "sess-stranded",
        request: "run the export again",
        ack: "Bek\u00fcldve.",
        request_kind: "invocation",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-stranded",
      compacted: "sess-stranded",
      saturation: {
        outcome: "compacted-then-continued",
        rejected: { action: "new", cwd: "HOME_DIR" },
      },
    },
    mockOnly: true,
  },
  {
    name: "saturation: the rejected branch is what a change of mind executes",
    // The reaction row. A prior dispatch was diverted to a new session; the person wants the
    // old one after all, and the stored alternative is an address \u2014 so this routes through
    // the ordinary correction machinery rather than a fresh negotiation.
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.8) },
    decisions: [divertedDispatch],
    utterance: "ne, ink\u00e1bb a r\u00e9giben",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "run the fetch episodes workflow again",
        ack: "Rendben.",
        request_kind: "follow-up",
        corrects: "x1",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-fetch",
      corrects: divertedDispatch.ts,
      compacted: "sess-fetch",
    },
    mockOnly: true,
  },


  // The two live rows. Everything above is mocked, because the ladder's arithmetic is not
  // something to spend real calls on; these two are here because the classification is the
  // one part of this feature that is the model's judgment rather than a threshold. Same
  // saturated pool, same session, one utterance of each kind.

  {
    name: "saturation live: asking for the workflow again is an invocation",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.8) },
    spoken: [spoke("sess-fetch", "Fetched 12 episodes.", minutesAgo(3))],
    utterance: "run the fetch episodes workflow again",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "run the fetch episodes workflow again",
        ack: "Bek\u00fcldve.",
        request_kind: "invocation",
      },
    ],
    expect: {
      action: "new",
      cwd: join(PROJECTS_ROOT, "pipeline"),
      request_kind: "invocation",
      compacted: null,
    },
  },
  {
    name: "saturation live: asking about what that run did is a follow-up",
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.8) },
    spoken: [spoke("sess-fetch", "Fetched 12 episodes.", minutesAgo(3))],
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: {
      action: "continue",
      session_id: "sess-fetch",
      request_kind: "follow-up",
      compacted: "sess-fetch",
    },
  },

  {
    name: "saturation: a full session that is asleep cannot be compacted, so the person is asked",
    // Measured 2026-08-30: a sleeping session's pane is relaunched empty, Claude Code
    // answers /compact with "Not enough messages to compact", and the API still returns
    // 200. Delivering anyway would replay the full history onto the context with no room.
    sessions: [fetchSession],
    fill: { "sess-fetch": fillOf(0.85) },
    asleep: true,
    utterance: "why did it skip the last one?",
    scripted: [
      {
        action: "continue",
        session_id: "sess-fetch",
        request: "why did it skip the last one?",
        ack: "Bek\u00fcldve.",
        request_kind: "follow-up",
      },
    ],
    expect: {
      action: "clarify",
      compacted: null,
      watched: false,
      saturation: { band: "hard", outcome: "clarified" },
    },
    mockOnly: true,
  },

  // --- The quick path (C8): answered before the router, or abandoned to it ----------------
  {
    name: "quick: the spoken keyword answers directly, past the classifier",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(4))],
    utterance: "Gyors válasz. Mi a Kuramoto-modell?",
    scripted: [],
    quick: { jev: QUICK_PASS, answer: "A Kuramoto-modell csatolt oszcillátorok szinkronizációját írja le." },
    expect: {
      action: "answer",
      spoken: "Gyors válasz: A Kuramoto-modell csatolt oszcillátorok szinkronizációját írja le.",
      quick: { via: "keyword" },
      jevAsked: false,
      answererAsked: true,
    },
    mockOnly: true,
  },
  {
    name: "quick: an open gate answers directly",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(4))],
    utterance: "What does it mean that a school is COBIS accredited?",
    scripted: [],
    quick: { jev: QUICK_PASS, answer: "It means the school is a member of the Council of British International Schools." },
    expect: {
      action: "answer",
      spoken: "Quick answer: It means the school is a member of the Council of British International Schools.",
      quick: { via: "jev" },
      jevAsked: true,
      answererAsked: true,
    },
    mockOnly: true,
  },
  {
    name: "quick: the answerer's ROUTE hands the utterance to the router",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(4))],
    utterance: "How many invoices did I send last month?",
    scripted: [
      { action: "new", cwd: join(PROJECTS_ROOT, "pipeline"), request: "Count last month's invoices", ack: "New session: pipeline." },
    ],
    quick: { jev: QUICK_PASS, answer: "ROUTE" },
    expect: {
      action: "new",
      cwd: join(PROJECTS_ROOT, "pipeline"),
      quick: { via: "jev", outcome: "routed", reason: "answerer said ROUTE" },
      jevAsked: true,
      answererAsked: true,
    },
    mockOnly: true,
  },
  {
    name: "quick: a classifier timeout is the ordinary router path",
    sessions: [subtitleSession],
    spoken: [spoke("sess-subtitles", "The subtitle timing is fixed.", minutesAgo(4))],
    utterance: "What is the capital of France?",
    scripted: [
      { action: "new", cwd: "HOME_DIR", request: "What is the capital of France?", ack: "New session." },
    ],
    quick: {
      jev: { ok: false, kind: "timeout", detail: "no answer within 1500 ms", latency_ms: 1500 },
      answer: "Paris.",
    },
    expect: {
      action: "new",
      cwd: "HOME_DIR",
      quick: { via: "jev", outcome: "routed", reason: "jev timeout: no answer within 1500 ms" },
      jevAsked: true,
      answererAsked: false,
    },
    mockOnly: true,
  },
  {
    // The park's question is waiting for this very utterance; whatever its words, it is not
    // an orphan, so neither the classifier nor the answerer hears it.
    name: "quick: a parked request without the keyword goes to the router untouched",
    sessions: [subtitleSession],
    decisions: [quickPark],
    utterance: "What is the capital of France?",
    scripted: [
      {
        action: "new",
        cwd: join(PROJECTS_ROOT, "website"),
        request: "Re-run the subtitle export",
        ack: "New session: website.",
        resolves_park: true,
      },
    ],
    quick: { jev: QUICK_PASS, answer: "Paris." },
    expect: {
      action: "new",
      cwd: join(PROJECTS_ROOT, "website"),
      quick: null,
      jevAsked: false,
      answererAsked: false,
    },
    mockOnly: true,
  },
  {
    // The keyword is the owner's instruction about this utterance; the park keeps standing.
    name: "quick: the keyword answers even over a parked request",
    sessions: [subtitleSession],
    decisions: [quickPark],
    utterance: "Quick answer: what is the capital of France?",
    scripted: [],
    quick: { jev: QUICK_PASS, answer: "Paris is the capital of France." },
    expect: {
      action: "answer",
      spoken: "Quick answer: Paris is the capital of France.",
      quick: { via: "keyword" },
      jevAsked: false,
      answererAsked: true,
    },
    mockOnly: true,
  },
];

export interface RunOutcome {
  result: RouteResult;
  created: CreateSessionOptions[];
  messages: Array<{ id: string; text: string }>;
  /** Session ids a compaction was asked for, in the order asked. */
  compacted: string[];
  /** Compaction watches the run asked to start — recorded, never spawned. */
  watches: CompactWatchInput[];
  /** The throwaway state home this row ran in; `HOME_DIR` expectations resolve to it. */
  homeDir: string;
  /** How often the mocked classifier and answerer were asked. */
  jevCalls: number;
  answerCalls: number;
}

/** Runs one row in a throwaway state home, so rows cannot see each other's logs. */
export async function runCase(
  testCase: RoutingCase,
  options: { live: boolean },
): Promise<RunOutcome> {
  const home = mkdtempSync(join(tmpdir(), "bob-table-"));
  try {
    seedLedger(home, testCase.spoken ?? []);
    seedDecisions(home, testCase.decisions ?? []);

    const created: CreateSessionOptions[] = [];
    const messages: Array<{ id: string; text: string }> = [];
    const compacted: string[] = [];
    const watches: CompactWatchInput[] = [];
    let round = 0;
    let jevCalls = 0;
    let answerCalls = 0;
    const quick = testCase.quick;

    const deps: RouteDeps = {
      client: {
        listSessions: async () => testCase.sessions,
        postMessage: async (id: string, text: string) => {
          messages.push({ id, text });
          return { pendingId: null };
        },
        createSession: async (createOptions: CreateSessionOptions) => {
          created.push(createOptions);
          return { id: "conv_created" };
        },
        // The peek reads a transcript; rows describe sessions through their spoken lines,
        // so the extract is built from those rather than a second fixture format.
        sessionItems: async (id: string) =>
          (testCase.spoken ?? [])
            .filter((entry) => entry.session_id === id)
            .map((entry, index) => ({
              id: `${id}-${index}`,
              role: "assistant",
              text: entry.text,
              created_at: index,
            })),
        interrupt: async () => {},
        deleteSession: async () => {},
        answerQuestion: async () => {},
        compactSession: async (id: string) => {
          compacted.push(id);
          if (testCase.compactFails === true) {
            throw new OmnigentError("Compaction failed: runner returned 503", 503);
          }
        },
        sessionState: async () => ({
          status: "idle" as const,
          pending_inputs: [],
          runner_online: testCase.asleep === true ? false : true,
          // The table's sessions are bridge-born; the permission guard is exercised by its
          // own tests, not as a side effect of every row here.
          terminal_launch_args: ["--permission-mode", "bypassPermissions"],
          pending_question: null,
        }),
      },
      config: { ...DEFAULT_CONFIG, home_dir: home },
      paths: pathsFor(home),
      modelCall: options.live
        ? claudeCliCall
        : async () => {
            const answer = testCase.scripted[Math.min(round, testCase.scripted.length - 1)];
            round += 1;
            const raw = typeof answer === "string" ? answer : JSON.stringify(answer);
            // Rows say HOME_DIR; only the run knows where that is.
            return { raw: raw.replaceAll("HOME_DIR", home), latencyMs: 10 };
          },
      conventionText: "speak on finish",
      projectsRoot: PROJECTS_ROOT,
      projectDirs: PROJECT_DIRS.map((name) => ({
        name,
        last_activity_ms: null,
        description: null,
      })),
      speak: async () => {},
      now: () => NOW,
      lockOptions: { pollMs: 5 },
      // A row declares a candidate's fill outright; staging a transcript to imply one would
      // be testing the reader, which has its own suite.
      fillOf: (session) => testCase.fill?.[session.id] ?? null,
      // Recorded, never spawned: a table run that forked a two-minute process per row would
      // be a different kind of suite entirely.
      startCompactWatch: (input) => {
        watches.push(input);
        return true;
      },
      ...(quick === undefined
        ? {}
        : {
            quick: {
              askJev: async () => {
                jevCalls += 1;
                return quick.jev;
              },
              answerCall: async () => {
                answerCalls += 1;
                return { raw: quick.answer, latencyMs: 15 };
              },
            },
          }),
    };

    return {
      result: await route(testCase.utterance, deps),
      created,
      messages,
      compacted,
      watches,
      homeDir: home,
      jevCalls,
      answerCalls,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** `HOME_DIR` in a row's expectation stands for the throwaway home of that run. */
export function resolveExpectedCwd(expected: string, homeDir: string): string {
  return expected === "HOME_DIR" ? homeDir : expected;
}

/** The decision log lives at one path; a row that seeds none leaves the file absent. */
function seedDecisions(home: string, entries: DecisionLogEntry[]): void {
  if (entries.length === 0) return;
  const path = pathsFor(home).decisionLog;
  mkdirSync(join(home, "logs"), { recursive: true });
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function seedLedger(home: string, entries: SpokenLogEntry[]): void {
  mkdirSync(join(home, "spoken"), { recursive: true });
  const byDay = new Map<string, string[]>();
  for (const entry of entries) {
    const day = entry.ts.slice(0, 10);
    const lines = byDay.get(day) ?? [];
    lines.push(JSON.stringify(entry));
    byDay.set(day, lines);
  }
  for (const [day, lines] of byDay) {
    writeFileSync(join(home, "spoken", `${day}.jsonl`), `${lines.join("\n")}\n`, "utf8");
  }
}
