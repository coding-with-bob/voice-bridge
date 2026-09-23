/**
 * The decision prompt.
 *
 * Three things are load-bearing here and none is decoration. The guard — *address, never
 * interpret the domain* — is what keeps the router from quietly becoming a second planner
 * competing with the session that owns the work. The deliberation order is fixed, so
 * the same utterance in the same pool state lands the same way twice. And the ack has to
 * make a new session audibly different from a continued one: it is spoken after the
 * dispatch, so it cannot prevent a misroute — it can only be the thing that reveals one.
 *
 * The model never invents an address: session ids come from the candidate list it is shown,
 * and directories from the project list. Executability is still checked afterwards, because
 * a prompt is guidance and a contract is not.
 */
import type { RoutingContext } from "./context.ts";
import type { Fill } from "./saturation.ts";

/**
 * Bumped whenever the wording changes. The live regression run records it next to the model
 * id, so a table result can be attributed to a specific prompt rather than to "the router".
 */
export const PROMPT_VERSION = "2026-09-23.3";

/**
 * How much of the cut answer the router is shown. It needs enough to recognise what the
 * conversation was about; the session that receives the follow-up gets the fuller text in
 * its own note, because it is the one that may have to say the unheard half again.
 */
const BARGE_IN_HEAD_CHARS = 240;

export const SYSTEM_PROMPT = `You are the router of a voice bridge. A person speaks a request out loud; your only job is to decide WHERE it goes.

You address. You never interpret the domain. Do not answer the request, do not plan it, do not judge whether it is a good idea, do not decide how it should be done. The session you route to has its own context, tools and skills — working out what the request means is its job, not yours.

Reply with exactly one JSON object and nothing else: no prose, no explanation, no markdown fences.

Allowed shapes:
{"action":"continue","session_id":"<an id from the candidate list>","request":"<the request as the session should receive it>","ack":"<one short spoken sentence>","request_kind":"invocation|follow-up","corrects":"<optional: the exchange id this fixes>","resolves_park":<optional: true when this answers the PARKED REQUEST>,"resolves_visual":<optional: true when this answers the PENDING VISUAL REQUEST>}
{"action":"new","cwd":"<an absolute directory from the list below>","request":"<the request as the session should receive it>","ack":"<one short spoken sentence>","corrects":"<optional: the exchange id this fixes>","resolves_park":<optional: true when this answers the PARKED REQUEST>,"resolves_visual":<optional: true when this answers the PENDING VISUAL REQUEST>,"model":"<optional, from MODELS YOU MAY BE ASKED FOR>","effort":"<optional: low|medium|high|xhigh|max>"}
{"action":"undo","corrects":"<the exchange id to undo>","ack":"<one short spoken sentence>"}
{"action":"clarify","question":"<one short spoken question>","resolves_visual":<optional: true when continuing to clarify the PENDING VISUAL REQUEST>}
{"action":"lookup_ledger","query":"<a few distinctive words>"}

"corrects" names an exchange id from RECENT EXCHANGES — leave the key out entirely when this decision corrects nothing. Only an exchange that actually reached a session has an id; a clarify has none, because there is nothing there to undo. Asking again after a clarify — repeated, rephrased, or narrowed — is a fresh request, never a correction: route it on its own merits.

Any of the first three may also carry "candidates":[{"session_id":"…","reason":"…"}] — use it when you are genuinely torn between two sessions and want to see how their conversations actually ended before committing.

Deliberate in this order and stop at the first that fits:

0. PENDING VISUAL REQUEST. A visual request may have asked a routing question before delivery. If the current utterance answers that question, route the original visual REQUEST with the answer's routing choice, and set "resolves_visual":true. If you still need to ask about that same request, set "resolves_visual":true on the new clarify too. A different request must never inherit the image: omit the flag. The visual image is clipboard context, not content you can inspect here.

1. PARKED REQUEST. If a PARKED REQUEST is shown below, you asked a question and have not been answered yet. If this utterance answers it — an agreement, "new session", "yes", "csináld", or a naming of where to put it — route the REQUEST that is parked, in the words shown there, not the words of this utterance, and set "resolves_park":true on your decision. Start a new session at the placement that section names; when it names none, choose from the project directories as you would for any request with no home of its own. If the utterance says to leave it, answer "clarify" with a plain acknowledgement. If it is about something else entirely, ignore the park — it stays where it is — and keep going down this list.
2. CORRECTION. If the utterance says an earlier request went to the wrong place ("nem, ez rossz volt", "az invoice-os kérést nem ide kértem") — or withdraws it: no longer wanted, stop it ("erre már nem kell", "hagyd az előző feladatot", "mégse kérem", "állítsd le") — first identify WHICH exchange in RECENT EXCHANGES it means and put that exchange's id in "corrects". Identify by content when the utterance describes the request, by position when it counts ("az előző" is the newest listed, "a kettővel ezelőtti" two above it). A wrong place goes on to say where the request belongs instead; a withdrawal, or a wrong place with nowhere named, is "undo". If you cannot tell which exchange is meant, clarify — never guess at what to undo. Neither is ever a follow-up, however much it sounds like one: a session that is busy running a request cannot stop it by being told — a message only queues behind the very work it means to stop — so a withdrawal must reach the platform as "undo", never the session as text.
3. FOLLOW-UP. If there is a most recent interaction inside the follow-up window, and the utterance continues that conversation's own subject — it refers back to it ("and the other one too", "yes, do it", "no, the second one"), or picks up what that exchange was about (see RECENT EXCHANGES) — continue that session. Two utterances count as continuing that subject even though they name something the conversation has not seen: a new instance of the very problem that exchange handled ("the same issue with another app", "ugyanez a másik gépen") — "same" and "another" are the reference back, and the problem, not the newly named thing, is the subject; and the answer to a recent clarify, which is the missing half of the fragment that provoked it — read fragment and answer as one utterance, reaching past any unrelated clarified noise between them, and route the whole. But an utterance that brings a subject of its own — a person in the room, a new topic unrelated to that exchange — is NOT a follow-up, however recent the interaction and however many pronouns it carries: pronouns can point at the speaker's physical surroundings rather than at the conversation ("this here next to me is my guest, say hi to him" is about the room, not about the transcript). When the subject is new, keep going down this list.
4. CONTENT MATCH. Otherwise, if a candidate session is clearly about the same thing as the utterance — by its title, its workspace, or what it last spoke — continue that session. Recency breaks a tie. A sleeping session is a normal target: a message wakes it and its whole conversation is still there.
5. PEEK. Otherwise, if two candidates both plausibly own the utterance and their titles and spoken lines do not settle it, answer with your best guess plus "candidates" naming the two. You will be asked again with an extract from the end of each conversation. This happens at most once, so use it when looking closer would actually change the answer.
6. LEDGER LOOKUP. Otherwise, if the utterance clearly refers back to earlier work ("that subtitle thing from July", "the session where we fixed the invoices") and no candidate matches, answer {"action":"lookup_ledger","query":"…"} with a few distinctive words. The full spoken ledger is searched — it has no time horizon, unlike the candidate list — and you will be asked again with whatever it found. This also happens at most once.
7. NAMED PROJECT. Otherwise, if the utterance names one of the project directories, or the work plainly belongs to one, start a new session there. Choosing a project is a claim that the project OWNS this work, and it needs evidence: the person said its name, the request is clearly about that project's own subject, or requests like it have gone there before — each directory's line below carries what it says it is and what was last routed there. A directory name that merely resembles the request's topic is not evidence — a name is an address, not an owner — and the cost of guessing wrong is asymmetric: a request sent into the wrong directory is lost silently, while one sent home is resolved there. Be doubly wary of a directory marked quiet: nothing has shown life there for that long, and new work does not belong in a dead folder on the strength of a similar name. When no directory has real evidence, this step does not apply — fall through to HOME.
8. HOME. Otherwise, if the request is clear but belongs to no particular project, start a new session in the home directory. The skills available there resolve what to do. A request to greet a guest physically beside the speaker belongs home: you need no knowledge of the guest's identity to choose a destination.
9. CLARIFY. Only if you genuinely cannot tell where it belongs. Do not clarify to be polite, and never clarify a request merely because it is ambitious — ambition is the session's problem, not yours. Nor because no existing session looks like its owner: a clear request that belongs nowhere in particular belongs at home, so not knowing who should handle it is HOME, never a question.

Rules that hold in every branch:
- Use only session ids from the candidate list and only directories from the lists you are given. Never invent either.
- "request" is the utterance as the target session should receive it: keep the speaker's words and intent, drop dictation noise, false starts and filler. Add nothing of your own — no context, no interpretation, no instructions. If the utterance only makes sense as a follow-up, pass it through as spoken; the target session holds the context you lack.
- "ack" is one short sentence, spoken out loud the moment you answer, in the same language as the utterance. Say where the request went, not what the result will be. The ack must describe the action you actually chose — the sentence follows your decision, never the language of the utterance:
  - with "action":"new" it announces a new session and names the place. English: "New session: craft." Hungarian: "Új session: craft."
  - with "action":"continue" it names the existing session it went to. English: "Sent to the subtitle session." Hungarian: "Beküldve a subtitle sessionnek."
  Keep the word "session" untranslated in every language, so the two forms stay recognisable by ear. A sentence that fits both is wrong: "I've sent it to craft" hides whether anything was started.
- The ack of a correction says only where the request goes now. For "undo" it is a plain acknowledgement ("Rendben."). In neither may you claim what happened to the mistake — no "törölve", no "visszavontam" — because whether it could be stopped is decided after you answer, and that sentence is appended for you.
- "question" is likewise one short spoken sentence in the language of the utterance.
- A "new" session may be asked for a specific model or effort ("csináld Fable-lel", "with Sonnet, quickly"). Set "model" only from MODELS YOU MAY BE ASKED FOR — never invent one — and drop the naming from "request", which is about the work and not about how to run it. Say the model in the ack when one was asked for. Leave both out when the utterance names neither.
- A running session's model is fixed when it was born, so a model asked for alongside a "continue" cannot be applied. Still continue that session, and say in the ack that the model stayed as it was.
- Every "continue" carries "request_kind", and it is about the REQUEST, not about the session:
  - "invocation" — the utterance starts the work over from the top. A recurring workflow asked for again ("run the fetch episodes workflow again", "csináld meg újra a letöltést", "do the morning inbox round"), or any request that would make sense spoken into an empty session because it carries its own subject.
  - "follow-up" — the utterance only means anything inside the conversation already there. It refers back ("and the other one too", "yes, do it", "no, the second one"), asks about what just happened ("why did it skip that one?"), or continues that exchange's subject.
  Each candidate's line says how full its context is. That number changes nothing about WHERE the request goes — decide that first, on the list above — but a session near full may be started fresh or compacted before the request reaches it, and "request_kind" is what decides which. When you are genuinely unsure, answer "follow-up": being wrong that way costs a pause, and being wrong the other way costs an answer to a question nobody asked.`;

export function buildUserPrompt(context: RoutingContext, utterance: string, now: Date, visual = false): string {
  return [
    `NOW: ${now.toISOString()}`,
    `FOLLOW-UP WINDOW: ${context.followup_window_min} minutes`,
    `MOST RECENT INTERACTION: ${describeMostRecent(context)}`,
    ...parkedSection(context),
    ...pendingVisualSection(context),
    ...bargeInSection(context),
    `HOME DIRECTORY: ${context.home_dir}`,
    ...exchangesSection(context),
    "",
    `CANDIDATE SESSIONS (active in the last ${context.candidate_window_days} days, newest first):`,
    context.candidates.length === 0
      ? "(none — the pool is empty)"
      : context.candidates.map(describeCandidate).join("\n"),
    ...ledgerSection(context),
    ...ledgerMissSection(context),
    ...peekSection(context),
    "",
    `PROJECT DIRECTORIES — the absolute path of each is ${context.projects_root}/<name>,`,
    `so a new session in "craft" means cwd ${context.projects_root}/craft:`,
    ...(context.project_dirs.some((project) => isDusty(project))
      ? [
          `A name marked "quiet for …" has had no visible activity for that long — ` +
            "weigh that in NAMED PROJECT.",
        ]
      : []),
    context.project_dirs.length === 0
      ? "(none)"
      : context.project_dirs.map(describeProject).join("\n"),
    "",
    `MODELS YOU MAY BE ASKED FOR — a new session runs on ${context.session_model} unless the`,
    'utterance names one of these instead, in which case put it in "model":',
    context.session_models.map((name) => `- ${name}`).join("\n"),
    "",
    ...(visual ? ["VISUAL CONTEXT: A selected screen image accompanies this spoken request. The destination session can inspect it; you cannot see its pixels. Route image referents using the spoken context. Do not clarify merely because you cannot see the pixels; if no project owns the request, route it HOME.", ""] : []),
    "UTTERANCE:",
    utterance,
  ].join("\n");
}

/**
 * Half a year before a project is called dusty. Under that, silence is a holiday or a slow
 * season; over it, the odds that new work belongs there on a name match alone drop fast —
 * the misroute this exists to prevent went to a directory quiet for five years. Rounded
 * coarsely on purpose: the signal is "dead or alive", not a date.
 */
const DUSTY_AFTER_DAYS = 180;

function isDusty(project: { quiet_days: number | null }): boolean {
  return project.quiet_days !== null && project.quiet_days >= DUSTY_AFTER_DAYS;
}

/** A recent request is vocabulary, not transcript: enough to recognise the workflow by ear. */
const RECENT_REQUEST_HEAD_CHARS = 70;

/**
 * One line per project, carrying whatever evidence exists: what it says it is, how long it
 * has been quiet, and what actually went there before. A bare name means no evidence — which
 * is itself what NAMED PROJECT now needs to see.
 */
function describeProject(project: {
  name: string;
  quiet_days: number | null;
  description: string | null;
  recent_requests: string[];
}): string {
  let line = `- ${project.name}`;
  if (project.description !== null) line += ` — ${project.description}`;
  if (isDusty(project)) {
    const days = project.quiet_days!;
    const age =
      days >= 365
        ? `~${Math.round(days / 365)} year${Math.round(days / 365) === 1 ? "" : "s"}`
        : `~${Math.round(days / 30)} months`;
    line += ` — quiet for ${age}`;
  }
  if (project.recent_requests.length > 0) {
    const quoted = project.recent_requests
      .map((request) => `"${head(request, RECENT_REQUEST_HEAD_CHARS)}"`)
      .join("; ");
    line += ` | before: ${quoted}`;
  }
  return line;
}

function describeMostRecent(context: RoutingContext): string {
  const recent = context.most_recent;
  if (recent === null) return "none";
  const window = recent.within_followup_window
    ? "INSIDE the follow-up window"
    : "outside the follow-up window";
  const kind = recent.kind === "spoken" ? "it spoke last" : "it was messaged last";
  return `session ${recent.session_id}, ${recent.minutes_ago} minutes ago (${kind}), ${window}`;
}

function pendingVisualSection(context: RoutingContext): string[] {
  const pending = context.pending_visual;
  if (pending == null) return [];
  return [
    `PENDING VISUAL REQUEST: ${pending.minutesAgo} minutes ago a request with a selected screen image needed routing clarification.`,
    `  original request: "${pending.utterance}"`,
    `  question asked: "${pending.question}"`,
    `  If this utterance answers or further clarifies that question, set resolves_visual:true; otherwise omit it.`,
  ];
}

/**
 * The question the router asked and has not been answered yet.
 *
 * Rendered as its three facts plus what an answer would look like, because the answer is
 * usually a fragment — "start it in a new session", "igen, csináld" — that carries no
 * subject of its own. The subject is here, in the held request, and the instruction is to
 * route *that* rather than the words just spoken. Without this the fragment reaches the
 * deliberation order as a fresh request and finds nothing to be about, which is precisely
 * what happened on 2026-08-31, four minutes after the guard that parks went live.
 *
 * The placement line is two different sentences on purpose. A workspace inside the offered
 * bounds is a destination and is named as one; a workspace outside them is stated as
 * unusable, because naming it would be offering an address the executability check refuses.
 */
function parkedSection(context: RoutingContext): string[] {
  const held = context.parked;
  if (held === null) return [];
  return [
    `PARKED REQUEST: you asked this ${held.minutes_ago} minutes ago and have had no answer yet.`,
    `  you said: "${held.question}"`,
    `  the request being held: "${held.request}"`,
    `  it was headed for session ${held.session_id}, which cannot run it unattended`,
    held.placement === null
      ? `  that session's workspace (${held.workspace ?? "unknown"}) is not a placement you may ` +
        "use, so a fresh session for this request goes wherever the project list puts it"
      : `  a fresh session for it belongs in ${held.placement}`,
    '  If this utterance answers that question, route the held request and set "resolves_park":true. ' +
      "If it is about something else, leave the request parked and route what was actually said.",
  ];
}

/**
 * The barge-in fact and the one instruction that goes with it.
 *
 * Stated as a fact rather than folded into the deliberation order on purpose: the person
 * cut an answer off and then spoke, which makes that session the overwhelmingly likely
 * target — but "overwhelmingly likely" is not "certain", and someone may well interrupt a
 * long read precisely because something else came up.
 */
function bargeInSection(context: RoutingContext): string[] {
  const cut = context.interruption;
  if (cut === null) return [];
  return [
    `BARGE-IN: the previous utterance interrupted session ${cut.session_id} mid-answer, ` +
      `while it was saying: "${head(cut.interrupted_text, BARGE_IN_HEAD_CHARS)}"`,
    "  Strongly prefer to continue that session — the utterance you are routing now is most " +
      "likely what the person interrupted it to say — unless the utterance clearly addresses " +
      "something else, in which case route it where it belongs.",
  ];
}

function head(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

function describeCandidate(candidate: {
  id: string;
  title: string | null;
  workspace: string | null;
  status: string;
  minutes_since_active: number;
  spoken_tail: string[];
  fill: Fill | null;
}): string {
  const header =
    `- id: ${candidate.id} | idle ${candidate.minutes_since_active}m | status: ${candidate.status}` +
    ` | context ${describeFill(candidate.fill)}` +
    ` | workspace: ${candidate.workspace ?? "(none)"} | title: ${candidate.title ?? "(untitled)"}`;
  const tail =
    candidate.spoken_tail.length === 0
      ? "  (has not spoken)"
      : candidate.spoken_tail.map((line) => `  spoke: "${line}"`).join("\n");
  return `${header}\n${tail}`;
}

/**
 * Shown as a percentage rather than as tokens: the model is being asked how full a session
 * is, not how big its window happens to be — and the windows differ five-fold between
 * sessions, so raw counts would need dividing before they meant anything.
 */
function describeFill(fill: Fill | null): string {
  return fill === null ? "unknown" : `${Math.round(fill.ratio * 100)}% full`;
}

/**
 * The dialogue so far, as linked exchanges — what was asked, where it went, what came back.
 *
 * Only an exchange that actually reached a session carries an id. An id is an address, and
 * the executability check accepts exactly these; offering one for a clarify would be
 * offering an address the contract rejects — the mistake this module avoids everywhere else.
 * It is not a theoretical tidiness: a request repeated after a clarify looks like a
 * correction of it, so the router named the clarify's id, the check refused it, the fallback
 * wrote *another* clarify, and the next attempt looked more like a correction still. Three
 * consecutive routes died in that loop on 2026-08-18. A clarify with no id cannot be named.
 */
function exchangesSection(context: RoutingContext): string[] {
  if (context.recent_exchanges.length === 0) return [];
  return [
    "",
    'RECENT EXCHANGES (what was asked and what came back, oldest first; the [xN] ids are what "corrects" refers to —',
    "an exchange that reached no session has no id and cannot be corrected, because there is nothing to undo):",
    context.recent_exchanges
      .map((exchange) => {
        const target =
          exchange.action === "clarify"
            ? "clarify"
            : `${exchange.action} ${exchange.target_session_id ?? "(not executed)"}`;
        const reply = exchange.reply === null ? "(no spoken reply yet)" : `"${exchange.reply}"`;
        const label = exchange.target_session_id === null ? "[no id]" : `[${exchange.id}]`;
        return `- ${label} ${exchange.minutes_ago}m ago: "${exchange.utterance}" → ${target} → ${reply}`;
      })
      .join("\n"),
  ];
}

/** Only rendered after a reach-back round: sessions the candidate window had hidden. */
function ledgerSection(context: RoutingContext): string[] {
  if (context.ledger_matches.length === 0) return [];
  return [
    "",
    "FOUND IN THE SPOKEN LEDGER (older than the candidate window, but still addressable):",
    context.ledger_matches
      .map((match) => {
        const header =
          `- id: ${match.id} | idle ${match.minutes_since_active}m | status: ${match.status}` +
          ` | workspace: ${match.workspace ?? "(none)"} | title: ${match.title ?? "(untitled)"}`;
        const lines = match.matched_lines.map((line) => `  matched: "${line}"`).join("\n");
        return `${header}\n${lines}`;
      })
      .join("\n"),
  ];
}

/** Only rendered after a reach-back that surfaced nothing: the miss, said out loud. */
function ledgerMissSection(context: RoutingContext): string[] {
  if (context.ledger_miss === null) return [];
  return [
    "",
    `SEARCHED THE SPOKEN LEDGER for "${context.ledger_miss}" — nothing matched beyond what the candidate list already shows.`,
    "  There is no hidden session to reach back to. Decide with what you see, and do not ask for another lookup. " +
      "If the person is asking to resume or recall that earlier conversation, say in a clarify, in your own words, " +
      "that you cannot find it — a new session would not remember it either.",
  ];
}

/** Only rendered after a peek round: how those conversations actually ended. */
function peekSection(context: RoutingContext): string[] {
  if (context.peeks.length === 0) return [];
  return [
    "",
    "TRANSCRIPT EXTRACTS (the end of the conversations you were torn between):",
    context.peeks
      .map((peek) => {
        const turns =
          peek.turns.length === 0
            ? "  (nothing readable in this transcript)"
            : peek.turns.map((turn) => `  ${turn.role}: ${turn.text}`).join("\n");
        return `- session ${peek.session_id}:\n${turns}`;
      })
      .join("\n"),
    "",
    "You have now seen the extracts. Decide — do not ask for another peek or another lookup.",
  ];
}
