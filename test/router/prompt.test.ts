import { describe, expect, test } from "bun:test";
import { SYSTEM_PROMPT, buildUserPrompt } from "../../src/router/prompt.ts";
import type { RoutingContext } from "../../src/router/context.ts";

const NOW = new Date("2026-08-15T12:00:00.000Z");

const context = (overrides: Partial<RoutingContext> = {}): RoutingContext => ({
  candidates: [
    {
      id: "s1",
      title: "subtitle pipeline",
      workspace: "/Users/sam/dev/craft",
      status: "idle",
      minutes_since_active: 4,
      spoken_tail: ["The subtitles are done."],
      fill: null,
    },
  ],
  most_recent: {
    session_id: "s1",
    kind: "spoken",
    minutes_ago: 4,
    within_followup_window: true,
  },
  interruption: null,
  parked: null,
  ledger_matches: [],
  ledger_miss: null,
  peeks: [],
  recent_exchanges: [],
  projects_root: "/Users/sam/dev",
  project_dirs: [
    { name: "craft", quiet_days: 3, description: null, recent_requests: [] },
    { name: "pipeline", quiet_days: null, description: null, recent_requests: [] },
  ],
  session_models: ["claude-opus-5", "claude-fable-5"],
  session_model: "claude-opus-5",
  home_dir: "/Users/sam/bob",
  followup_window_min: 30,
  candidate_window_days: 14,
  digest: "1 candidates",
  ...overrides,
});

describe("SYSTEM_PROMPT — the discipline is stated, not implied", () => {
  test("carries the guard against interpreting the domain", () => {
    expect(SYSTEM_PROMPT).toContain("never interpret the domain");
    expect(SYSTEM_PROMPT).toContain("Do not answer the request");
  });

  test("fixes the deliberation order", () => {
    const order = [
      "PARKED REQUEST",
      "CORRECTION",
      "FOLLOW-UP",
      "CONTENT MATCH",
      "PEEK",
      "LEDGER LOOKUP",
      "NAMED PROJECT",
      "HOME",
      "CLARIFY",
    ];
    const positions = order.map((step) => SYSTEM_PROMPT.indexOf(step));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("names all three actions and forbids inventing an address", () => {
    for (const action of ["continue", "new", "clarify"]) {
      expect(SYSTEM_PROMPT).toContain(`"action":"${action}"`);
    }
    expect(SYSTEM_PROMPT).toContain("Never invent");
  });

  test("asks for bare JSON, since anything else has to be salvaged", () => {
    expect(SYSTEM_PROMPT).toContain("exactly one JSON object");
    expect(SYSTEM_PROMPT).toContain("no markdown fences");
  });

  /**
   * Regression (2026-08-15, first real use): "greet the guest next to me" went to the
   * torrent session — deixis to the room satisfied "does not stand on its own" and the fixed
   * order stopped there. Replayed: the old wording misroutes 3/3, an unconstrained model 0/3.
   * The recipe was the defect, so the recipe now carries the distinction.
   */
  test("a follow-up must continue the conversation's subject, not the room's", () => {
    expect(SYSTEM_PROMPT).toContain("NOT a follow-up");
    expect(SYSTEM_PROMPT).toContain("subject of its own");
    expect(SYSTEM_PROMPT).toContain("about the room");
  });

  test("states that a sleeping session is a normal target", () => {
    expect(SYSTEM_PROMPT).toContain("A sleeping session is a normal target");
  });

  /**
   * The ack is the whole early-warning system for a misroute: the person hears where the
   * request went and corrects by ear. That only works if a new session and a continued one
   * cannot be mistaken for each other — "I've sent it to craft" fits both and so warns of
   * nothing.
   *
   * The binding to the action is stated because a worked example alone is not enough.
   * Observed live (2026-08-16, opus-5): given a Hungarian utterance the model chose the
   * Hungarian *sentence pattern* over its own branch, answering `new` while announcing
   * "Beküldve a sorozat letöltés sessionnek" — a continue, naming the one session in sight.
   * An ack that contradicts the decision is worse than a vague one: it reports a misroute
   * that did not happen and hides the one that did.
   */
  test("the ack separates a new session from a continued one, audibly", () => {
    expect(SYSTEM_PROMPT).toContain("must describe the action you actually chose");
    expect(SYSTEM_PROMPT).toContain("New session: craft.");
    expect(SYSTEM_PROMPT).toContain("Sent to the subtitle session.");
    expect(SYSTEM_PROMPT).toContain('Keep the word "session" untranslated');
  });

  /**
   * A correction has the form of a follow-up and the opposite meaning: it says the last
   * address was wrong. Deliberated before FOLLOW-UP, or the fix is delivered to the very
   * session that received the mistake.
   */
  /**
   * Regression (2026-08-17, first microphone trial): "erre már nincs szükségem, hagyd az
   * előző feladatot" routed as a follow-up — a polite stop message queued behind the very
   * task it meant to stop, read only after that task finished. A withdrawal claims no wrong
   * address, so the wrong-address-only vocabulary let it fall through. Stopping a running
   * dispatch is a platform act only the router can perform; the session cannot interrupt
   * its own turn, and a queued message is by definition too late.
   */
  test("withdrawing a request is correction vocabulary, not a message to the session", () => {
    expect(SYSTEM_PROMPT).toContain("withdraws it");
    expect(SYSTEM_PROMPT).toContain("már nem kell");
    expect(SYSTEM_PROMPT).toContain("cannot stop it by being told");
  });

  /**
   * Observed in the same trial: the undo ack said "visszavontam" before the repair had run,
   * and the code then appended the real outcome — so "withdrew it" was spoken twice, once
   * as a claim and once as a fact. The recipe now forbids the claim on the undo branch too.
   */
  test("an undo ack acknowledges without claiming an outcome", () => {
    expect(SYSTEM_PROMPT).toContain('For "undo" it is a plain acknowledgement');
  });

  test("a correction is considered before anything can swallow it as a follow-up", () => {
    expect(SYSTEM_PROMPT.indexOf("CORRECTION")).toBeLessThan(SYSTEM_PROMPT.indexOf("FOLLOW-UP"));
    expect(SYSTEM_PROMPT).toContain("Neither is ever a follow-up");
    // Identification is semantic, and refusal to guess is stated, not implied.
    expect(SYSTEM_PROMPT).toContain("identify WHICH exchange");
    expect(SYSTEM_PROMPT).toContain("never guess at what to undo");
    expect(SYSTEM_PROMPT).toContain('"corrects"');
  });

  /**
   * Model choice is a birth property, like placement — so it is offered the same way: a
   * closed list plus "never invent", held to it afterwards by the executability check.
   * It cannot apply to a continue: Omnigent persists `terminal_launch_args` onto the
   * session, so a revived session comes back on the model it was born with.
   */
  test("a model may be asked for by voice, on a new session only", () => {
    expect(SYSTEM_PROMPT).toContain("MODELS YOU MAY BE ASKED FOR");
    expect(SYSTEM_PROMPT).toContain("fixed when it was born");
    expect(SYSTEM_PROMPT).toContain('drop the naming from "request"');
  });
});

describe("buildUserPrompt", () => {
  test("visual take hints at an image without exposing pixels or a clipboard marker", () => {
    const prompt = buildUserPrompt(context(), "what is this?", NOW, true);
    expect(prompt).toContain("VISUAL CONTEXT: A selected screen image accompanies this spoken request");
    expect(prompt).toContain("what is this?");
    expect(prompt).not.toContain("image-check");
    expect(buildUserPrompt(context(), "what is this?", NOW)).not.toContain("VISUAL CONTEXT");
  });
  test("puts the utterance in, verbatim and last", () => {
    const prompt = buildUserPrompt(context(), "and do the other one too", NOW);
    expect(prompt).toContain("and do the other one too");
    expect(prompt.trimEnd().endsWith("and do the other one too")).toBe(true);
  });

  test("shows each candidate with what routing decides on", () => {
    const prompt = buildUserPrompt(context(), "x", NOW);
    expect(prompt).toContain("id: s1");
    expect(prompt).toContain("idle 4m");
    expect(prompt).toContain("/Users/sam/dev/craft");
    expect(prompt).toContain("subtitle pipeline");
    expect(prompt).toContain('spoke: "The subtitles are done."');
  });

  test("flags the most recent interaction and whether it is inside the window", () => {
    expect(buildUserPrompt(context(), "x", NOW)).toContain("INSIDE the follow-up window");
    const stale = context({
      most_recent: { session_id: "s1", kind: "dispatch", minutes_ago: 90, within_followup_window: false },
    });
    const prompt = buildUserPrompt(stale, "x", NOW);
    expect(prompt).toContain("outside the follow-up window");
    expect(prompt).toContain("it was messaged last");
  });

  test("lists the placement vocabulary so no path has to be guessed", () => {
    const prompt = buildUserPrompt(context(), "x", NOW);
    expect(prompt).toContain("- craft");
    expect(prompt).toContain("- pipeline");
    expect(prompt).toContain("/Users/sam/bob");
  });

  // Regression: the first live run produced cwd "<home>/hey-bob" because the prompt listed
  // bare project names and the only absolute path in sight was the home directory. Names
  // without their root are an invitation to guess.
  test("spells out the absolute form of a placement path, not just the names", () => {
    const prompt = buildUserPrompt(context(), "x", NOW);
    expect(prompt).toContain("/Users/sam/dev/<name>");
    expect(prompt).toContain("/Users/sam/dev/craft");
  });

  test("says plainly when there is nothing to continue", () => {
    const prompt = buildUserPrompt(context({ candidates: [], most_recent: null }), "x", NOW);
    expect(prompt).toContain("(none — the pool is empty)");
    expect(prompt).toContain("MOST RECENT INTERACTION: none");
  });

  test("renders recent exchanges as linked question-and-answer, oldest first", () => {
    const prompt = buildUserPrompt(
      context({
        recent_exchanges: [
          {
            id: "x1",
            ts: "2026-08-15T11:00:00.000Z",
            minutes_ago: 23,
            utterance: "mi volt a legutolsó sorozat?",
            action: "continue",
            target_session_id: "sess-tv",
            reply: "A Star Trek S04E04 letöltése kész.",
          },
          {
            id: "x2",
            ts: "2026-08-15T11:58:00.000Z",
            minutes_ago: 2,
            utterance: "Hiabob köszönj, Marcinak!",
            action: "clarify",
            target_session_id: null,
            reply: "Melyikre gondolsz?",
          },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("RECENT EXCHANGES");
    // The ids are the correction vocabulary, and they are offered only where they can be used.
    expect(prompt).toContain('the [xN] ids are what "corrects" refers to');
    expect(prompt).toContain('[x1] 23m ago: "mi volt a legutolsó sorozat?" → continue sess-tv → "A Star Trek S04E04');
    expect(prompt).toContain('→ clarify → "Melyikre gondolsz?"');
    expect(prompt.indexOf("legutolsó sorozat")).toBeLessThan(prompt.indexOf("Hiabob"));
  });

  /**
   * Regression (2026-08-18): every exchange used to carry an id, including clarifies — but
   * the executability check accepts only exchanges that dispatched. Asking again after a
   * clarify looks like a correction of it, so the router named the clarify's id, the check
   * refused it, the fallback wrote another clarify, and the next attempt looked more like a
   * correction still. Three consecutive routes died in that loop. An id the contract would
   * reject must not be offered — the rule the rest of the router already follows.
   */
  test("an exchange that reached no session carries no id to name", () => {
    const prompt = buildUserPrompt(
      context({
        recent_exchanges: [
          { id: "x1", ts: "2026-08-15T11:58:00.000Z", minutes_ago: 2, utterance: "valami", action: "clarify", target_session_id: null, reply: "Melyikre gondolsz?" },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("[no id]");
    expect(prompt).not.toContain("[x1]");
    expect(prompt).toContain("has no id and cannot be corrected");
  });

  test("the recipe says a repeat after a clarify is a request, not a correction", () => {
    expect(SYSTEM_PROMPT).toContain("a clarify has none");
    expect(SYSTEM_PROMPT).toContain("Asking again after a clarify");
    expect(SYSTEM_PROMPT).toContain("never a correction");
  });

  test("no exchanges section before anything has happened", () => {
    expect(buildUserPrompt(context(), "x", NOW)).not.toContain("RECENT EXCHANGES");
  });

  test("an exchange with no reply yet says so", () => {
    const prompt = buildUserPrompt(
      context({
        recent_exchanges: [
          { id: "x1", ts: "2026-08-15T11:59:00.000Z", minutes_ago: 1, utterance: "u", action: "new", target_session_id: "sess-x", reply: null },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("(no spoken reply yet)");
  });

  test("says nothing about peeks or the ledger until a round has actually happened", () => {
    const prompt = buildUserPrompt(context(), "x", NOW);
    expect(prompt).not.toContain("FOUND IN THE SPOKEN LEDGER");
    expect(prompt).not.toContain("SEARCHED THE SPOKEN LEDGER");
    expect(prompt).not.toContain("TRANSCRIPT EXTRACTS");
  });

  test("a lookup that found nothing is said out loud, with the query and a no-retry instruction", () => {
    const prompt = buildUserPrompt(context({ ledger_miss: "Faraday cage" }), "x", NOW);
    expect(prompt).toContain('SEARCHED THE SPOKEN LEDGER for "Faraday cage"');
    expect(prompt).toContain("nothing matched");
    // The instruction that breaks the identical-re-ask loop: decide, don't look again.
    expect(prompt).toContain("do not ask for another lookup");
    // And the decision it owes for a remembering request: an honest question, not amnesia.
    expect(prompt).toContain("cannot find it");
  });

  test("renders ledger matches with the lines that surfaced them", () => {
    const prompt = buildUserPrompt(
      context({
        ledger_matches: [
          {
            id: "july",
            title: "subtitle work",
            workspace: "/Users/sam/dev/craft",
            status: "idle",
            minutes_since_active: 54_000,
            spoken_tail: [],
            fill: null,
            matched_lines: ["The subtitle pipeline is done."],
          },
        ],
      }),
      "that subtitle thing from July",
      NOW,
    );
    expect(prompt).toContain("FOUND IN THE SPOKEN LEDGER");
    expect(prompt).toContain("older than the candidate window");
    expect(prompt).toContain("id: july");
    expect(prompt).toContain('matched: "The subtitle pipeline is done."');
  });

  test("renders peek extracts and closes the door on a second round", () => {
    const prompt = buildUserPrompt(
      context({
        peeks: [
          {
            session_id: "s1",
            turns: [
              { role: "user", text: "fix the timing" },
              { role: "assistant", text: "Timing fixed." },
            ],
          },
        ],
      }),
      "the other one too",
      NOW,
    );
    expect(prompt).toContain("TRANSCRIPT EXTRACTS");
    expect(prompt).toContain("user: fix the timing");
    expect(prompt).toContain("assistant: Timing fixed.");
    expect(prompt).toContain("do not ask for another peek");
  });

  test("an empty extract says so rather than showing a blank session", () => {
    const prompt = buildUserPrompt(
      context({ peeks: [{ session_id: "s1", turns: [] }] }),
      "x",
      NOW,
    );
    expect(prompt).toContain("(nothing readable in this transcript)");
  });

  test("marks a session that has never spoken, rather than leaving a blank", () => {
    const silent = context({
      candidates: [
        {
          id: "s2",
          title: null,
          workspace: null,
          status: "waiting",
          minutes_since_active: 1,
          spoken_tail: [],
          fill: null,
        },
      ],
    });
    const prompt = buildUserPrompt(silent, "x", NOW);
    expect(prompt).toContain("(has not spoken)");
    expect(prompt).toContain("(untitled)");
    expect(prompt).toContain("status: waiting");
  });
});

describe("the barge-in bias", () => {
  const cut = (text: string) => ({
    ts: "2026-08-15T11:59:00.000Z",
    session_id: "s1",
    answer_id: "a-1",
    interrupted_text: text,
    unplayed_texts: [],
  });

  test("names the session, the moment, and what it was saying when it was cut", () => {
    const prompt = buildUserPrompt(
      context({ interruption: cut("The second half of the answer was never heard.") }),
      "and what about the other one",
      NOW,
    );
    expect(prompt).toContain("BARGE-IN");
    expect(prompt).toContain("s1");
    expect(prompt).toContain("The second half of the answer was never heard.");
  });

  test("tells the router what to do with it — prefer that session, but not blindly", () => {
    const prompt = buildUserPrompt(context({ interruption: cut("…") }), "x", NOW);
    expect(prompt).toContain("continue");
    expect(prompt.toLowerCase()).toContain("unless");
  });

  test("a long cut is shown by its head — the router needs the topic, not the transcript", () => {
    const long = `${"word ".repeat(200).trim()} END`;
    const prompt = buildUserPrompt(context({ interruption: cut(long) }), "x", NOW);
    expect(prompt).not.toContain("END");
    expect(prompt).toContain("…");
  });

  test("no barge-in, no section — the ordinary utterance sees nothing about it", () => {
    expect(buildUserPrompt(context(), "x", NOW)).not.toContain("BARGE-IN");
  });
});

describe("the parked request the guard is still holding", () => {
  const park = (overrides: Partial<NonNullable<RoutingContext["parked"]>> = {}) => ({
    ts: "2026-08-15T11:57:00.000Z",
    minutes_ago: 3,
    request: "Run the inbox triage, only the email rules and the daily brief",
    session_id: "s1",
    workspace: "/Users/sam/dev/craft",
    placement: "/Users/sam/dev/craft",
    question: "That one waits for approvals; say new session, or take it at the computer.",
    ...overrides,
  });

  test("shows the question, the held request and where it was headed", () => {
    const prompt = buildUserPrompt(context({ parked: park() }), "start it in a new session", NOW);
    expect(prompt).toContain("PARKED REQUEST");
    expect(prompt).toContain("Run the inbox triage, only the email rules and the daily brief");
    expect(prompt).toContain("That one waits for approvals");
    expect(prompt).toContain("s1");
    expect(prompt).toContain("3 minutes ago");
  });

  test("names the placement a fresh session may use when there is one", () => {
    const prompt = buildUserPrompt(context({ parked: park() }), "x", NOW);
    expect(prompt).toContain("/Users/sam/dev/craft");
  });

  /**
   * The live shape of the park this section exists for: a UI-born session in the OS home,
   * which the guard may not divert into. Naming that directory as the destination would be
   * offering an address the executability check refuses — the one mistake this module
   * avoids everywhere else.
   */
  test("an unusable workspace is stated as unusable, not offered as a destination", () => {
    const prompt = buildUserPrompt(
      context({ parked: park({ workspace: "/Users/sam", placement: null }) }),
      "x",
      NOW,
    );
    expect(prompt).toContain("/Users/sam");
    expect(prompt).toContain("not a placement you may use");
  });

  test("says what an answer looks like and what to set on it", () => {
    const prompt = buildUserPrompt(context({ parked: park() }), "x", NOW);
    expect(prompt).toContain('"resolves_park":true');
    // And that an unrelated utterance leaves it standing, rather than consuming it.
    expect(prompt.toLowerCase()).toContain("something else");
  });

  test("no park, no section — the ordinary utterance sees nothing about it", () => {
    expect(buildUserPrompt(context(), "x", NOW)).not.toContain("PARKED REQUEST");
  });
});

describe("context fill on the candidate list", () => {
  const filled = (ratio: number) => ({
    tokens: Math.round(ratio * 200_000),
    window: 200_000,
    ratio,
    source: "pool" as const,
  });

  test("each candidate says how full it is", () => {
    const prompt = buildUserPrompt(
      context({
        candidates: [
          {
            id: "s1",
            title: "fetch episodes",
            workspace: "/Users/sam/dev/tv",
            status: "idle",
            minutes_since_active: 4,
            spoken_tail: [],
            fill: filled(0.8727),
          },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("context 87% full");
  });

  test("a session nothing measured says so, rather than reading as empty", () => {
    // The distinction is the whole point: "unknown" must not look like "0% full", or the
    // router would read an unmeasured session as the roomiest one on the list.
    const prompt = buildUserPrompt(context(), "x", NOW);
    expect(prompt).toContain("context unknown");
    expect(prompt).not.toContain("context 0% full");
  });

  test("the percentage is of that session's own window, not of a fixed one", () => {
    const prompt = buildUserPrompt(
      context({
        candidates: [
          {
            id: "s1",
            title: "long context",
            workspace: null,
            status: "idle",
            minutes_since_active: 1,
            spoken_tail: [],
            fill: { tokens: 250_000, window: 1_000_000, ratio: 0.25, source: "pool" },
          },
        ],
      }),
      "x",
      NOW,
    );
    // 250k tokens is a quarter of this session and would be over the wall of another.
    expect(prompt).toContain("context 25% full");
  });
});

describe("the invocation / follow-up classification", () => {
  test("every continue is asked for one", () => {
    expect(SYSTEM_PROMPT).toContain('"request_kind"');
    expect(SYSTEM_PROMPT).toContain("invocation");
    expect(SYSTEM_PROMPT).toContain("follow-up");
  });

  test("the classification is about the request, never about the session", () => {
    expect(SYSTEM_PROMPT).toContain("about the REQUEST, not about the session");
  });

  test("it must not disturb where the request goes", () => {
    expect(SYSTEM_PROMPT).toContain("changes nothing about WHERE the request goes");
  });

  test("uncertainty resolves to follow-up — the recoverable error", () => {
    expect(SYSTEM_PROMPT).toContain('genuinely unsure, answer "follow-up"');
  });
});

describe("staleness is shown as dust on the name, and ownership needs evidence", () => {
  test("a project quiet for months carries the mark; a fresh or unknown one stays bare", () => {
    const prompt = buildUserPrompt(
      context({
        project_dirs: [
          { name: "craft", quiet_days: 3, description: null, recent_requests: [] },
          { name: "gmail", quiet_days: 1900, description: null, recent_requests: [] },
          { name: "tapes", quiet_days: 200, description: null, recent_requests: [] },
          { name: "pipeline", quiet_days: null, description: null, recent_requests: [] },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("- craft\n");
    expect(prompt).toContain("- pipeline\n");
    expect(prompt).toContain("- gmail — quiet for ~5 years");
    expect(prompt).toContain("- tapes — quiet for ~7 months");
  });

  test("the mark is explained only when something carries it", () => {
    const marked = buildUserPrompt(
      context({ project_dirs: [{ name: "gmail", quiet_days: 400, description: null, recent_requests: [] }] }),
      "x",
      NOW,
    );
    expect(marked).toContain("quiet for");
    expect(marked).toContain("no visible activity");
    const unmarked = buildUserPrompt(context(), "x", NOW);
    expect(unmarked).not.toContain("no visible activity");
  });

  test("half a year of quiet is the threshold — a project merely on holiday is not dusty", () => {
    const prompt = buildUserPrompt(
      context({ project_dirs: [{ name: "tapes", quiet_days: 179, description: null, recent_requests: [] }] }),
      "x",
      NOW,
    );
    expect(prompt).toContain("- tapes\n");
    expect(prompt).not.toContain("tapes — quiet");
  });

  test("NAMED PROJECT demands ownership evidence and names the cost of resemblance", () => {
    expect(SYSTEM_PROMPT).toContain("a name is an address, not an owner");
    expect(SYSTEM_PROMPT).toContain("marked quiet");
    const step = SYSTEM_PROMPT.slice(
      SYSTEM_PROMPT.indexOf("NAMED PROJECT"),
      SYSTEM_PROMPT.indexOf("8. HOME"),
    );
    expect(step).toContain("evidence");
    expect(step).toContain("gone there before");
    expect(step).toContain("HOME");
  });
});

describe("a project line carries what it is and what came here before", () => {
  test("description and history render on the name's line, in that order", () => {
    const prompt = buildUserPrompt(
      context({
        project_dirs: [
          {
            name: "tv",
            quiet_days: 2,
            description: "TV Time → Trakt migration",
            recent_requests: ["Run the fetch episodes workflow", "mark watched"],
          },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain(
      '- tv — TV Time → Trakt migration | before: "Run the fetch episodes workflow"; "mark watched"',
    );
  });

  test("dust joins the same line when the project is both described and dead", () => {
    const prompt = buildUserPrompt(
      context({
        project_dirs: [
          {
            name: "gmail",
            quiet_days: 1900,
            description: "PHP Gmail API quickstart",
            recent_requests: [],
          },
        ],
      }),
      "x",
      NOW,
    );
    expect(prompt).toContain("- gmail — PHP Gmail API quickstart — quiet for ~5 years");
  });

  test("a long request is cut, not spilled — vocabulary, not transcript", () => {
    const prompt = buildUserPrompt(
      context({
        project_dirs: [
          {
            name: "tv",
            quiet_days: null,
            description: null,
            recent_requests: ["a".repeat(120)],
          },
        ],
      }),
      "x",
      NOW,
    );
    const line = prompt.split("\n").find((l) => l.startsWith("- tv"))!;
    expect(line.length).toBeLessThan(100);
    expect(line).toContain("…");
  });
});
