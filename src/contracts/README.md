# Interface contracts (C1–C8)

The seams between the pieces of the voice bridge, pinned before the pieces are built so
each increment can be tested against the contract rather than against another piece's internals.
Authority: this file — the single public record of the contracts; the design work that
produced them (including C7 and the barge-in amendments to C1/C2/C5/C6) lives in the
author's private planning notes.

**Changing a contract is a deliberate commit** touching the contract module and every consumer —
never a silent drift.

| Contract | Subject | Where it lives |
|---|---|---|
| C1 | `bobsay` CLI surface | prose, below · implemented in `src/cli/bobsay.ts` |
| C2 | spoken log + recency derivation | [`spoken-log.ts`](./spoken-log.ts) |
| C3 | `~/bob/defaults.yaml` | [`config.ts`](./config.ts) · loader in `src/config/load.ts` |
| C4 | Omnigent pool client surface | prose, below · implemented in `src/omnigent/client.ts` (M2) |
| C5 | router decision JSON + decision log | [`decision.ts`](./decision.ts) |
| C6 | speak-on-finish convention | prose, below · canonical text in `~/bob/CLAUDE.md` |
| C7 | playback queue metadata, interruption record, pause protocol | [`playback.ts`](./playback.ts) |
| C8 | quick answer: frozen Jev gate, `answer` decision, `quick` log field | [`quick-answer.ts`](./quick-answer.ts) |

---

## C1 — `bobsay` CLI contract

```
bobsay [--session <id>] [--answer <id>] [--voice <engine:voice>] [--engine elevenlabs|say] [--json] "<text>"
```

- **Exit 0** = spoken (or queued and then spoken). **Nonzero** = could not speak at all, after fallback.
  Sub-codes: `1` = playback failed even after the fallback; `2` = the call was rejected before any
  audio (bad voice reference, contradicting `--engine`, malformed config, nothing speakable left).
- `--json` emits `{spoken_text, engine, voice, log_path, truncated, answer_id}`.
- `--answer <id>` (added 2026-08-18, barge-in): the answer this call is a chunk of — a free-form
  token minted by the caller, shared by every chunk of one chained answer. Recorded in the C7
  ticket body and the C2 line. Absent → `answer_id: null`: a single-call answer needs no id to be
  interruptible as a unit, because the chunk *is* the answer.
- **A killed bobsay silences its player** (obligation added 2026-08-18, barge-in): SIGTERM/SIGINT
  cleanup must kill the owned native player (or compatibility `afplay` / fallback `say` child)
  before exiting, not just release the ticket.
  This is what makes `bob hush` = "SIGTERM the holder pid" sufficient.
- **An interruption is not a failure** (added 2026-08-18, after the first one in the wild): when
  the signal arrives while a C7 quiet window stands, the kill came from `bob hush` — a person
  deciding they had heard enough — and bobsay exits **0** with an explicit stderr line saying so
  and forbidding a retry. A nonzero status here is read by the calling session as a failed
  command, and the sensible thing to do with a failed command is run it again: a cut answer was
  re-spoken in full five seconds later, before the person's follow-up had even arrived. Exit 0
  hides nothing — how much was heard is in the C2 ledger, sentence by sentence, and what was not
  is in the C7 record. A kill with no quiet window standing still exits 143/130 as before.
- Side effects, in this order: play audio (serialized via a file lock) → **on successful playback**
  append the C2 log line. The log records only what was actually heard; a failed playback writes no line.
- **Native playback lifecycle** (implementation update 2026-09-26; CLI and ledger shapes unchanged):
  one Swift / AVAudioEngine child per `bobsay` invocation receives sentence files over stdin.
  It retains the audio output across sentences and acknowledges only `dataPlayedBack`, including
  output-device latency. The TypeScript pipeline then appends that sentence to C2 and advances
  C7. End-of-call cleanup stops the helper; it also watches for parent death. Separate calls
  sharing an `--answer` id still own separate helpers. An absent native build warns and uses
  `afplay`; it does not change the interruption or completion contract.
- A single call is capped at `MAX_SPOKEN_CHARS` (5,000 — runaway protection, roughly five minutes of
  audio, **not** a format rule). A cut is **never silent**: stderr names how many characters fell and
  tells the session to split into paragraph-sized calls, and `--json` reports `truncated: true`.
  (Amended 2026-08-15: the original 600 was a summary-length rule and silently cut a real spoken
  answer mid-sentence on the first day of content-length speech.)
- **Sessionless calls** (no `--session`, e.g. router acks) log with `session_id: null`.
- Fallback from ElevenLabs to `say` is **audible, never silent**: the sentence is still spoken, in
  the macOS voice, and the log names the engine that actually spoke.
- Two environment variables sit outside C3 on purpose, because they are secrets or platform
  detail rather than behaviour: `ELEVENLABS_API_KEY` (env, else Keychain service of the same name)
  and `ELEVENLABS_MODEL_ID` (defaults to `eleven_flash_v2_5`).

## C4 — pool client surface

The only module that talks to Omnigent (`src/omnigent/client.ts`):

```ts
listSessions()
createSession({workspace, permissionMode, appendSystemPrompt?}) → {id}
postMessage(id, text)
stopSession(id)
sessionItems(id)
health()
```

Three methods beyond the six C4 names, added deliberately in M2 and documented here rather than
smuggled in: `listAgents()` and `listHosts()` (`createSession` resolves the claude-native agent and
an online host through them; `bob doctor` reports on both), and `deleteSession()` — reserved for
doctor deleting the throwaway session it created itself, because a smoke-test session left in the
pool becomes a routing candidate forever. The invariant that matters is unchanged: **no call to the
Omnigent API lives outside this module.** (HTTP in general does live elsewhere — the
ElevenLabs engine speaks to its own API. The rule is about one platform, not one protocol.)

- `answerQuestion(id, elicitationId, answers)` resolves the `AskUserQuestion` dialog a session is
  parked on (`accept`, answers keyed by question text); `sessionState(id)` reports that dialog as
  `pending_question`. A parked session takes no message — see the README section on sessions
  parked on their own question.

- `listSessions()` returns **the whole pool, walked page by page** (cursor `after` + `has_more`,
  100 per page, capped at ten pages), not the server's default first page of 20. The horizon
  downstream is the router's candidate window and nothing else: taking the first page as the pool
  silently shortened that window to whatever twenty sessions happened to cover, and shortened
  reach-back to nothing, since a session old enough to need reach-back is exactly one the first
  page no longer holds. `limit` is a ceiling on the result, not the page size.

- `terminal_launch_args` carries `--permission-mode` / `--append-system-prompt`.
  **Verified live on 2026-08-15** (M2 risk probe): a marker planted via `--append-system-prompt`
  came back from the spawned session, so C6 uses this path and needs no first-message fallback.
- Parse `session.status` **defensively**: the payload is inconsistently data-wrapped vs flat, and a
  stray `response.completed` can appear at turn start.
- Auth: spawned sessions inherit the machine's standard chain — Claude Code authenticates to the
  local llmp proxy with an env key, the proxy uses subscription OAuth upstream. The "API Usage
  Billing" statusline is a cosmetic artifact of that path, not metered billing. **No env stripping.**

## C6 — speak-on-finish convention

One canonical text, stored at `~/bob/CLAUDE.md` and reused **verbatim** by the router when spawning
(injected via `--append-system-prompt`; sessions born in `~/bob` also pick it up from the CLAUDE.md).

The convention text is **generic** — it carries no concrete session id, because the id only exists
after `createSession` returns. The router therefore prefixes **every message it delivers** —
`continue` included, not just the first on spawn — with a delimited metadata block:

```
[bob metadata — not part of the request: your session id is <id>. This request was spoken — <owner_name> may not be watching any terminal — so on top of whatever you print, speak your answer: bobsay --session <id> "<what to say>". One plain sentence when you report on work; the whole answer when the answer itself is what was asked to be heard. Speak a question out loud before you park the turn on it]
```

A visual voice take adds a second delimited `[bob image: ...]` transport block **before**
the spoken request. It names the selected image's general pasteboard change count and
requires `bob image-check <count>` before the session reads the clipboard. A failed check
means the image was replaced or lost: the session asks for a new take and never uses a
different image. This block is stripped from user speech if forged, like the metadata and
interruption blocks. The router model sees only a visual-context flag, never pixels or
clipboard data; Omnigent still receives one `input_text` message. This is a clipboard
protocol, not an atomic image attachment, so queued delivery can require recapture.

A visual request that clarifies before dispatch records only the clipboard generation and
its original decision-log timestamp. The next router call derives that pending request
from the log. The router marks an answer with `resolves_visual`; another clarification
of that same request carries the original marker forward, and a dispatch consumes it by
recording the origin timestamp. An unrelated request does not receive the image. The
follow-up window bounds the pending request, and a newer visual capture supersedes it.
Clipboard validity is rechecked at the eventual dispatch boundary.

`<owner_name>` is C3 configuration, not a constant: the block ships to whoever installs the bridge,
and a session must never be handed someone else's name as fact.

The convention states that this block is transport metadata: never quote it, never treat it as
content — so a "write this request verbatim to a file" task does not capture it.

**The block is also the voice signal** (amended 2026-08-15, after first real use). Only the router
ever writes it, so a request carrying it arrived *spoken* — the person may not be watching any
terminal — and the convention tells the session to speak its answer with `bobsay` on top of
whatever it prints. A typed message never carries the block. Before this, a session had no way to
tell the two apart and had to guess the medium of its answer; the first real day produced exactly
that failure — a voice question answered in markdown, in silence. Migration note: sessions spawned
before the amendment carry the older convention text in their system prompt (there is no way to
re-inject it), so the rule fully lands for sessions born from now on; the old pool ages out.

**The block carries the speak rule inline** (amended 2026-08-16, after the migration note above
came due). The "old pool ages out" bet lost within a day: a session spawned the morning before the
voice-signal amendment was revived — revival replays the launch args, frozen convention included —
and answered a spoken question in markdown, in silence. There is no way to re-inject a system
prompt, but the block reaches every session on every routed message, so the speak rule (spoken
request → answer out loud, sized report-vs-answer) now rides inside the block itself instead of
only pointing at convention text a stale session may not have. Invariant the tests pin: no `]`
before the closing bracket, or the strip regex would leave a smuggleable tail.

**A question is spoken before the turn parks on it** (amended 2026-08-17). Asking is not finishing,
so the finish-of-work rule never reached it: a session opened an `AskUserQuestion` dialog and stood
silent for 91 seconds, until someone happened to look at a terminal. Nothing else covers the gap —
the turn does not end, so a Stop hook would not fire, and Claude Code's `Notification` hook has only
two types (`permission_prompt`, `idle_prompt`), neither emitted for that dialog. The rule is
deliberately a convention first: no evidence exists that sessions ignore it, because it had never
been asked for. It rides the block as well as the convention, on the 2026-08-16 reasoning above —
the same lengthening of the block, bought for the same reason. If a spoken turn is later found
opening a question dialog with no `bobsay` in front of it, the deterministic form is a `PreToolUse`
hook on `AskUserQuestion`. The way back is the router's: a spoken reply routed to a session parked
on the dialog is given as the dialog's answer, not posted (amended 2026-10-10).

**Speech comes in two sizes** (amended 2026-08-15, same day, second failure). The convention
distinguishes *reporting on work* — one plain sentence, as before — from *the answer itself being
the thing to hear* (an explanation, a recap, anything the request wants read out): the whole
answer, in **as few `bobsay` calls as the C1 cap allows — one whenever it fits**; a genuinely
longer answer splits at big natural boundaries, chained in a single command. The original text
knew only the one-sentence report, so a spoken "refresh my memory of these movies" got a single
sentence while the real answer sat unread in markdown — and when explicitly asked to read it out,
the C1 cap of that era cut both chunks mid-sentence. The first "paragraph-sized calls" phrasing of
this amendment over-corrected: a four-call recap measured 9–12 s of silence between chunks, ~2–3 s
of it TTS fetch and the rest the session composing its next command — hence fewest-calls, and
chaining so no thinking pause lands mid-answer. Same migration note as above.

## C7 — playback queue metadata, interruption record, pause protocol

Types, schemas and constants in [`playback.ts`](./playback.ts); added 2026-08-18 for barge-in.
Three parts:

- **Ticket bodies.** A ticket in `~/bob/state/playback/` carries a JSON `TicketBody`
  (`session_id`, `answer_id`, `remaining_text`) instead of the old empty body. `remaining_text`
  starts as the full cleaned, capped text and is rewritten by the holder at every sentence
  boundary — which makes `bob hush` the single writer of the interruption record: everything it
  needs is on disk, at sentence precision. A body that fails to parse is treated as metadata-less
  (kill-eligible as holder, never matched by answer filters); an old-format ticket must not wedge
  the queue.
- **Interruption record.** `bob hush` appends one `InterruptionRecord` line to
  `~/bob/logs/interruptions.jsonl` per barge-in that actually killed something. The record stores
  only the *unheard* side — the heard side is the C2 ledger's job, and the two must not disagree.
  Boundary, pinned: **the sentence playing at the moment of the kill counts as unheard** (it heads
  `interrupted_text` and has no ledger line) — a half-heard sentence is better repeated than
  dropped.
- **Pause protocol.** While a non-expired `~/bob/state/playback/pause.json` exists, no ordinary
  ticket becomes holder; a pause-exempt ticket (router ack path only) ignores it. Lifecycle:
  `bob hush` writes the marker; `bob route` deletes it after the ack has been spoken (success or
  failure); `bob resume` deletes it explicitly (the PTT cancel path); the deadline
  (`PAUSE_DEADLINE_MS`, 180 s) is the safety net, and expiry is loud — the next acquirer that
  finds an expired marker deletes it and warns on stderr.

## C8 — quick answer: frozen Jev gate, `answer` decision, `quick` log field

Types, schemas and constants in [`quick-answer.ts`](./quick-answer.ts); added 2026-10-31. A
general-knowledge question that belongs to no session is answered directly instead of through a
session birth. Three parts:

- **The gate is a measured artifact.** Classifier (`jev-1.13.0` at TypeSafe System One), the shared
  question prefix, the eight `noul` question texts and their key order, the thresholds (positive
  0.6, social 0.8, veto 0.5) and the 1.5 s timeout are frozen constants: every threshold was read
  off scores those exact texts produced on a replay of the real decision log. A change to any of
  them is a deliberate commit that re-runs the replay fixture; the contract test pins a fingerprint
  of the texts so that an edit cannot slip through. Precision-first by construction: anything that
  is not a clear pass, every error included, is the normal router path.
- **`answer` is a log decision, not a router decision.** `RouterDecisionSchema` does not gain it —
  the router model addresses sessions and may never emit `answer`; one that does has produced an
  invalid decision. The log entry's `decision` accepts `RouterDecision | AnswerDecision`
  (`LoggedDecisionSchema`). An answer entry is sessionless: `executed: false`,
  `target_session_id: null`, so it can never become the dispatch half of C2's recency derivation.
  The exchanges view shows it with the spoken line as its reply and no id — context for a
  follow-up, never an address.
- **`quick` records what the quick path saw**, on every entry where it ran: `via: "keyword"` (the
  person said the phrase; no classifier was asked) or `via: "jev"` with `model`, `latency_ms` and,
  when the classifier answered, the eight `scores`. On an `answer` entry it says how the utterance
  got there; on a routed entry it carries `outcome: "routed"` and a `reason` — the quick path was
  tried and abandoned. Absent when the code gate skipped the quick path.
