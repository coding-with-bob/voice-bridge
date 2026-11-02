# Hey Bob — the voice bridge

Push-to-talk voice entry into a pool of Claude Code sessions running on your own Mac. Hold a
hotkey, say a sentence, release: the request lands in the session that already holds the context
for it — or in a fresh one born in the right directory — and that session does the work with its
own tools and speaks the answer back.

[![The whole design on one page](docs/voice-bridge-overview.png)](https://coding-with-bob.github.io/voice-bridge/voice-bridge-visual.html)

It is not a cloud service and it has no daemon of its own. Two CLIs and a hotkey: `bob route`
decides, dispatches, acknowledges and exits; `bobsay` is what sessions call to speak. The session
pool underneath is [Omnigent](https://github.com/omnigent-ai/omnigent), adopted stock — we
orchestrate over it and never build into it.

**Two rules shape everything below.** The pool stays stock: Omnigent is configured and called
over HTTP, never patched, so an upgrade is a reinstall plus a `bob doctor` run rather than a
merge. And the bridge starts nothing that keeps running — the only long-lived processes are
Omnigent's own server and host daemon, and they are acceptable precisely because the server binds
loopback only, which is why `bob doctor` re-verifies the bind on every run instead of trusting
the config file that asked for it. One process does outlive a `bob route`, and only one: after
asking a session to compact itself the router leaves behind a watch that looks twice and exits
within three minutes ([below](#a-full-session-is-not-a-place-to-put-more-work)). It is bounded by
construction — no socket, no state, no model call — but it is a process, so it is named here
rather than hidden behind the rule.

**The picture page.** The diagram above is the cover of
[the full picture page](https://coding-with-bob.github.io/voice-bridge/voice-bridge-visual.html) —
the whole design, the routing walk-throughs and the barge-in, drawn rather than written. The
same page lives in the repo as [`docs/voice-bridge-visual.html`](docs/voice-bridge-visual.html)
(`open` it from a clone; GitHub shows the source). The cover is rendered from
the HTML diagram; [docs/README.md](docs/README.md) documents regeneration.

---

## Setup from zero

**Prerequisites:** macOS, [bun](https://bun.sh), Hammerspoon (the push-to-talk entry), ffmpeg
(trimming the silence ElevenLabs leaves on its clips), the Command Line Tools `swiftc` (building
the push-to-talk recorder and native speech player), and — for the typed fallback entry — Raycast with a dictation tool
(Monologue). Everything else is installed below.

### 1. Omnigent (the session pool)

```bash
uv tool install --python 3.12 omnigent
# or, for the exact build this was written against:
# uv tool install --python 3.12 git+https://github.com/omnigent-ai/omnigent.git
omnigent --version
```

Built and tested against **0.10.0.dev0 (`c4dd03c4`, built 2026-08-14)**. Upgrades are deliberate,
never automatic — reinstall, then re-run `bob doctor`, which is the thing that tells you whether
the platform still behaves the way the bridge assumes.

```bash
omnigent server --background     # binds 127.0.0.1:6767
omnigent host                    # the host daemon that launches terminals locally
```

Start terminal work with `omnigent claude` rather than `claude` when you want that session to
join the pool — voice reach-back can only see sessions the pool knows about.

The shell you start the pool from is not cosmetic: the daemon's `PATH` is what every session it
spawns resolves its tools against. [Section 9](#9-optional-starting-the-pool-at-login-with-a-path-that-resolves)
hands that job to launchd, through a login shell.

A session started from the web UI takes its workspace from the UI's own picker, not from the
daemon — set it there, and check the chip beside the composer before you send.

### 2. The code

```bash
git clone https://github.com/coding-with-bob/voice-bridge.git ~/dev/voice-bridge
cd ~/dev/voice-bridge
bun install && bun run build:player && bun link
```

`bun link` puts its shims in `~/.bun/bin`. If that directory is not on your PATH, put them
somewhere that is — `bobsay` has to be reachable from a bare environment and not just from your
interactive shell, because the thing that calls it is a spawned session:

```bash
ln -sf ~/.bun/bin/bob    ~/.local/bin/bob
ln -sf ~/.bun/bin/bobsay ~/.local/bin/bobsay
```

### 3. The state home

```bash
bob init
```

`~/bob` — or wherever `BOB_HOME` points — is the state home: configuration, the ledgers, and the
fallback workspace for requests that name no project. `bob init` builds it from nothing: the
`spoken/`, `logs/` and `state/` directories, a `CLAUDE.md` carrying the C6 speak-on-finish
convention, and a `defaults.yaml` in which every key is present, documented, and commented out —
so a fresh home behaves exactly like no config file at all and nothing in it can silently
disagree with the schema. It **never overwrites**: an existing file is reported and left exactly
as it is, which makes a second run a readable inventory of the home rather than a silent success.
Run it whenever you are unsure the home is complete.

The convention file is the reason the command exists. Without it a fresh clone routes perfectly
and never speaks back — the most confusing failure this thing has.

The state home is not part of this checkout and holds no code. Making it a git repo of its own is
a good idea; what to keep out of that repo is covered below.

**What to set first.** Everything in `defaults.yaml` is optional, but three things are worth a
minute:

- `owner_name` — the name sessions call you by. It travels in the spoken convention and in the
  metadata block that rides every routed request, so an answer is addressed to a person rather
  than to nobody. The default names nobody on purpose (`the owner`).
- `default_voice` — `say:Samantha` out of the box, a macOS system voice that needs no key at all
  (`say -v ?` lists what your machine has, including other languages). `elevenlabs:<voice-id>` is
  the upgrade, and [Voice](#4-voice-optional-but-the-point) is how to wire it.
- The ten sentences the bridge speaks **for itself**, never through a session:
  `clarify_fallback_text`, the three `correction_*_text` sentences (`undone`, `blocked`,
  `asleep`), the four `saturation_*_text` ones (`diverted`, `compacted`, `compact_failed`,
  `asleep`), and the two `permission_*_text` ones (`diverted`, `parked`). They are ordinary
  config strings with plain-English defaults — set them to whatever
  language you actually talk to the machine in (mine are Hungarian). Keep the word *session*
  untranslated in all of them: it is what makes "I started a new session" and "I sent it to the
  session" distinguishable by ear, which is the whole mechanism by which you catch a misroute.

**Where new sessions are born.** The placement vocabulary is simply the directory names under
`~/dev`: the router is shown the ones that exist, picks among them, and the choice is re-checked
against the filesystem before a session is created — so it cannot invent a plausible path. No
registry to maintain, and no `~/dev` at all is a valid state: then everything lands in the state
home.

Spawned sessions run on `session_model` / `session_effort` from `defaults.yaml` (`claude-opus-5`,
`high`), stated on every launch. Leaving them to Claude Code's own default would mean the model
you last picked for your own terminal silently becomes the model the voice bridge thinks with.

A single request can override the session model out loud — *"in pipeline, csináld Fable-lel:
listázd a docs mappa fájljait"*. No prefix or keyword convention: the router picks the model out
of ordinary speech, drops it from what the session is asked to do, and the ack says which model it
used, so a misread is audible within a second. The choices are `session_models`, offered to the
router as a list it may not add to and re-checked before the session is created. It applies to
**new sessions only** — Omnigent persists the launch args, so a session comes back on the model it
was born with, and asking for one alongside a continue is answered by the ack saying it stayed.

**Correcting a misroute.** If the ack names the wrong place, say so — *"nem, ez rossz volt, az
invoice exportos sessionbe"*. The router treats that as a correction rather than a follow-up,
identifies **which** request you mean against the recent exchanges — by content, or by position
when you count ("az előző", "a kettővel ezelőtti") — undoes what it can, and re-routes. A good
request that arrived between the mistake and the correction is untouched, and a correction the
router cannot pin to a specific exchange becomes a question, never a guess.

Withdrawing a request works the same way — *"erre már nincs szükségem, hagyd az előző
feladatot"* — and goes through the same undo machinery rather than being delivered as a polite
stop message. That distinction is not cosmetic: a busy session cannot stop its own turn by being
told, because the message queues behind the very work it means to stop. Stopping a running
dispatch is a platform act, and only the router can perform it.

One boundary is deliberate: **a request sent to an already-busy session can never be interrupted
later** — withdrawn only by note. A queued message merges into the running foreign turn at its
first tool boundary (measured: 3 s in, turn still running), so once it is out of the queue there
is no way to stop it without killing the work it hid inside. What makes the safe case provable
is a fact recorded at dispatch time: a message sent to an *idle* session started the turn now
running, and that turn — and only that — a correction may interrupt. What "undo" means depends on
what the mistake was: a session that exists only because of it is interrupted and deleted; a
message that has started running is interrupted; a message still queued behind unrelated work is
**not** interrupted, because that would cancel someone else's turn and let the mistake start next
anyway. In that last case the session is told to disregard the message — identified by its
content, never by "the previous one", which would be ambiguous the moment a legitimate request
arrived after the mistake — and the ack says it could not be pulled back. Deletion can only ever
reach a session the immediately preceding decision itself created (`correction_window_min`), and
only while nothing else has been dispatched to it since.

The question underneath all of it is mechanical: **has our own message started yet?** A dispatched
message comes back with a `pending_id`, and the session snapshot lists that id under
`pending_inputs` until it is consumed — still listed means still queued, gone means running or
already done. There is no dequeue endpoint anywhere in the pool, which is why the still-queued
case gets the honest answer instead of a destructive one.

**The state home is also a transcript of everything you have ever said to the machine, and
everything it has said back.** That is the point — reach-back reads it — and it is why the ledgers
are not in git: `logs/*.jsonl` and `spoken/*.jsonl` are gitignored, so the repo tracks only what a
person authors — `CLAUDE.md`, `defaults.yaml`, `.gitignore`. Git buys an append-only log nothing
anyway: the file already *is* the chronological record, and diff and blame are meaningless on
appended lines.

With the transcript out of it, the home repo is safe to give a remote — a private one, since what
remains is still yours. The ledgers, though, still need protecting, and the spoken log is what
reach-back reads, so they are backed up as *files* instead: a daily snapshot into iCloud Drive
with an age gate and a retention window, driven by Hammerspoon
([why not launchd](hammerspoon/README.md#the-daily-state-backup-heybob-backuplua--backup-bob-statesh)).

### 4. Voice (optional but the point)

The default voice is `say:Samantha`, a macOS system voice — no key, works immediately, and
`say -v ?` shows the rest of what your machine has, in every language it has. For ElevenLabs, put
the key in the environment as `ELEVENLABS_API_KEY` or in the Keychain (service
`ELEVENLABS_API_KEY`), pick a voice id, and set `default_voice: "elevenlabs:<id>"` in
`defaults.yaml`. `ELEVENLABS_MODEL_ID` overrides the model (default `eleven_flash_v2_5`), and
`elevenlabs_speed` in the same file adjusts the pace (0.7–1.2, default 1.0 — the voice's own).

The key is optional for speaking and required for listening. Without it, TTS falls back to macOS
`say` — audibly, in the other voice, never silently. But the push-to-talk entry transcribes with
ElevenLabs Scribe, so `bob dictate` needs the key, with the **speech_to_text** permission enabled
on it.

### 5. Entry

Three entries, one pipeline:

- **Push-to-talk (the everyday one):** [`hammerspoon/README.md`](hammerspoon/README.md) —
  hold Globe+Ctrl+Alt, speak, release. Hammerspoon records while the chord is held and hands
  the wav to `bob dictate`.
- **Visual voice take:** Right Option+B (Raycast Hyper+B on this machine) starts recording and
  opens a screen-region selector. Release the keys, select the region, and keep speaking.
  Press Globe+Ctrl+Alt once to end and send the speech with the selected clipboard image.
  See the clipboard limits in [`hammerspoon/README.md`](hammerspoon/README.md#visual-voice-takes).
- **Typed / fallback:** [`raycast/README.md`](raycast/README.md) — the Raycast script command
  with Monologue dictation; add the script directory, assign a hotkey, done.

### 6. Check it

```bash
bob doctor
```

Ten checks, and a failure names the command that fixes it. **Run it after every Omnigent
upgrade**, not just when something feels wrong: it re-verifies the loopback bind (the condition
that makes a standing server acceptable in the first place), the host daemon, the C6 convention,
the router's real decision call, and a full create-message-answer round trip in a throwaway
session it deletes afterwards.

The last check, **repair**, covers the primitives a correction is built on: that a message comes
back with a `pending_id`, and that an interrupt stops a turn this check started itself. The first
is the one worth running for — without it a correction can never prove a running turn is its own,
so it takes the conservative branch every time and silently stops interrupting anything. An
upgrade could take that away and nothing else in the system would notice.

### 7. Optional: the nightly sweep

`bob gc` stops sessions idle beyond `gc_idle_hours` — stop only, never delete. Running it on a
schedule is documented and deliberately **not** installed for you; a background job that stops
sessions is something you switch on knowingly.

```bash
cp launchd/com.heybob.gc.plist ~/Library/LaunchAgents/
# then edit the copy: launchd expands no $HOME, so every /Users/YOURNAME/... path
# inside must become a real absolute path before it is loaded
launchctl load ~/Library/LaunchAgents/com.heybob.gc.plist
```

There are four of them: the `bob` shim (wherever `bun link` put it), the `PATH` the job runs with,
and the two log paths under your state home. The plist file
([`launchd/com.heybob.gc.plist`](launchd/com.heybob.gc.plist)) says the rest, including why it
fires at 04:37.

### 8. Optional: routing auth through a proxy (llmp)

**Skip this whole section if you sign in to Claude Code the ordinary way.** The router looks for
`llmp` on PATH and falls back to plain `claude` when there is none, which on a normal login is the
correct launcher — and `bob doctor`'s **router** check exercises the real decision call either
way, so a wrong guess here cannot fail silently.

Read on only if your subscription auth reaches Claude Code through a local proxy such as llmp.
Then the claude-native harness must be pointed at the wrapper in this repo, so every spawned
session is its own llmp launch rather than an heir to whatever token the pool server captured at
startup ([why](#known-platform-quirks)). Stock Omnigent, configuration only:

```yaml
# ~/.omnigent/config.yaml
harness:
  claude-native:
    command: /path/to/voice-bridge/omnigent/claude-llmp
```

The host daemon reads this at startup, so `omnigent host stop` + `omnigent host --background`
after changing it — and start it with `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` unset, so
there is no borrowed credential in it to go stale in the first place.

### 9. Optional: starting the pool at login, with a PATH that resolves

Started by hand, the host daemon inherits its `PATH` from whatever terminal happened to launch
it — and that `PATH` is what `claude`, `llmp`, `tmux` and `bobsay` resolve against inside every
session it later spawns. Two consequences: the pool is down until you remember to start it, and
after any change to your shell environment the daemon keeps handing sessions the old one.

[`omnigent/com.felho.omnigent.plist`](omnigent/com.felho.omnigent.plist) fixes both. Adjust the
paths to your own home and install it with:

```bash
cp omnigent/com.felho.omnigent.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.felho.omnigent.plist
```

It runs `omnigent start` through a **login shell** rather than as a bare argv, because launchd's
own `PATH` contains neither `claude` nor `llmp` nor `tmux`, and a `PATH` baked into the plist as a
literal would rot on the next version-manager change. `RunAtLoad` without `KeepAlive` is likewise
deliberate: `omnigent start` returns as soon as the daemon it started has detached, and under
`KeepAlive` launchd would read that normal exit as a crash and relaunch it forever. Which is why
`launchctl print gui/$UID/com.felho.omnigent` reads `state = not running` while everything is
healthy — the job is a one-shot starter, and the thing to check is the daemon it left behind
(`pgrep -f omnigent.host._daemon_entry`, then the pool on `127.0.0.1:6767`).

**Shared voice bridge and MiniMe startup (2026-10-03).** Both clients use the same
local server and host; their sessions choose their own harness, model and workspace.
The launcher now explicitly enters `fnm exec --using=default` before starting Omnigent.
A login shell alone does not read `.zshrc`, so the previous launcher could find Claude
but not the fnm-installed Node/Codex after login. An inner `/bin/zsh -c` re-reads
`.zshenv` after fnm prepends its bin directory, preserving `~/.local/shims/claude`
as the voice bridge's first Claude executable. No Node version or temporary
multishell path is hardcoded. The fnm default must have Codex installed.

The source of the LaunchAgent stays in this repository; `mac-config` records its
installation and verification, without keeping a second copy. To update an existing
installation, first check `omnigent host status` and wait for ongoing work to finish.
Copy the plist, unload/reload the one-shot LaunchAgent, and stop the idle host through
`omnigent host stop` before bootstrap so it inherits the new environment. Merely
rerunning `omnigent start` reuses the existing host and does not refresh its PATH.
Verify both `codex-native` and `claude-native` readiness at `/v1/hosts`; also check
that the host still resolves Claude to the voice bridge shim.

Verification on 2026-10-03: an empty-environment invocation resolved Codex and
preserved the Claude shim. With no owned sessions running, the installed LaunchAgent
was reloaded and started the host successfully (exit 0). Both native harnesses
reported ready, both model catalogs responded, and the running host still resolved
Claude, llmp, tmux and bobsay through the expected paths. This checks startup and
readiness; it is not an end-to-end speech or MiniMe-task test, nor a reboot test.

**What it does not do — measured, after assuming otherwise.** The plist's `WorkingDirectory` does
*not* decide where a session started from the Omnigent **web UI** is born. That workspace is
chosen client-side: the UI's picker sends an explicit path, and the host only validates that the
directory exists (`host/connect.py`, `workspace.is_dir()`). The picker's default is the first
entry of the browser's `omnigent:recent-workspaces` for that host, and the host's home directory
when that list is empty — verified 2026-09-02 by driving the UI in a headless browser on a
throwaway profile, where the empty-recents default came up as the OS home.

This matters because the OS home is a poor birthplace for a session: it is not an
[offered placement](#a-session-that-stops-to-ask-is-not-a-place-to-send-a-spoken-request), so a
spoken request reaching it is parked rather than diverted to a fresh session; and it holds no
`CLAUDE.md`, so the session never learns the C6 speak-on-finish convention and answers silently.
The fix is in the UI, not here: pick the directory in the picker once — the chip beside the
composer must show it before you send — and it becomes that browser's remembered default. A
session's workspace is fixed at birth; `PATCH /v1/sessions/{id}` has no `workspace` field.

---

## The verbs

| Command | What it does |
|---|---|
| `bob init` | Create the state home — directories, the C6 convention file, a fully commented `defaults.yaml`. Idempotent and never overwrites; a second run is an inventory. `--home <dir>` for a home other than `$BOB_HOME`/`~/bob`, `--json`. |
| `bob route "<utterance>"` | Decide where the utterance goes, dispatch it, speak an acknowledgement, exit — or, for a general-knowledge question that belongs nowhere, answer it directly (the quick path below). `--dry-run` decides and logs without touching the pool or the speakers (the quick path's classifier and answerer still run, nothing is spoken); `--json` for the full decision. |
| `bob dictate <audio-file>` | Transcribe a recording with ElevenLabs Scribe, then run the same route pipeline on the transcript — the PTT entry's second half. Silence routes nothing and exits 0. `--stt-only` prints the transcript without routing; `--dry-run` and `--json` as on `route`. `--visual-change-count <n>` requires the selected image to remain on the clipboard and adds its guard to the session message. Needs the `ELEVENLABS_API_KEY` with the **speech_to_text** permission enabled; `ELEVENLABS_STT_MODEL_ID` overrides the model (default `scribe_v2`). |
| `bob image-check <change-count>` | Verify that the exact clipboard generation named by a visual request still contains an image. The destination session runs this before using the image; a changed clipboard fails closed. |
| `bob hush` | Barge-in: kill the answer that is playing (and the queued chunks of that same answer), write the interruption record, pause the queue. Audio only — never touches a session. PTT fires it before the recorder starts. `--json`. |
| `bob resume` | Lift the quiet window `bob hush` left standing — the PTT cancel path. `--json`. |
| `bob doctor` | The ten platform checks. `--quick` skips the spawn smoke test; `--json` for machines. Exit 1 on any failure, 2 on broken config. |
| `bob log` | The three logs as one timeline. `--reachbacks` for reach-backs only, `--spoken` / `--decisions` / `--gc` to narrow, `-n` for how many, `--json`. |
| `bob gc` | Stop sessions idle beyond `gc_idle_hours`. **Stop only — never delete.** `--dry-run` lists what it would touch. |
| `bobsay "<text>"` | Speak text and record what was heard in the ledger. One sentence for a status report; a content-length answer goes in one call when it fits (the cap is 5,000 chars, and a cut warns on stderr — never silent), split into as few chained calls as possible above that. `--session <id>` when a session is speaking, `--answer <id>` when chained calls form one answer, `--voice`, `--engine`, `--json`. |

Exit codes are uniform: **0** done, **1** could not do it, **2** the call or the setup was wrong.
A `bobsay` stopped by `bob hush` also exits **0** — an interruption is a decision, not a
failure — and says so on stderr, because a session that reads a failure runs the command again.

---

## The contracts (C1–C8)

The seams, pinned before the pieces were built. Full text in
[`src/contracts/README.md`](src/contracts/README.md); C2, C3, C5, C7 and C8 are zod schemas in
that directory. **Changing one is a deliberate commit touching the contract and every consumer.**

| | Subject | The part that matters |
|---|---|---|
| **C1** | `bobsay` CLI | The ledger records only what was actually *heard*: the log line is written after playback succeeds, never before. The ElevenLabs fallback is audible — you still hear the sentence, in the other voice. |
| **C2** | spoken ledger | `~/bob/spoken/YYYY-MM-DD.jsonl`, append-only. **No pointer files**: "most recent interaction" is derived at read time from this log and the decision log. One source of truth, no cache to drift. |
| **C3** | `~/bob/defaults.yaml` | One loader, both CLIs, strict schema — a typo'd key is a hard error, not a silent default. |
| **C4** | Omnigent client | The only module that speaks HTTP. Readers degrade unknown values instead of throwing; a missing session id is the one fatal defect. |
| **C5** | router decision | A discriminated union, so a structurally valid but *unexecutable* decision is impossible. Executability (does the session exist, is the path a directory?) is checked separately, before any side effect. |
| **C6** | speak-on-finish | One canonical text in `~/bob/CLAUDE.md`, injected verbatim into every spawned session. A delimited block rides **every** routed message: it carries the session id, and — since only the router writes it — marks the request as *spoken*, which is what tells the session to answer out loud. The convention marks it transport metadata, never content. |
| **C7** | playback queue | The interruption record stores only the *unheard* side; the heard side is C2's job, and the two must not disagree. The sentence playing when a barge-in lands counts as unheard — better repeated than dropped. |
| **C8** | quick answer | The Jev gate is a measured artifact: question texts, thresholds and timeout are frozen, and changing one re-runs the replay. `answer` lives in the decision log, never in the router model's vocabulary, and an answer entry is sessionless — it can never count as a dispatch. `bob route` runs it before the router model; the replay fixture and the live trial are the evidence. |

**The router addresses; it never interprets the domain.** It answers two questions — does a
pooled session already hold this context, and if not, where should a new one be born — and
leaves what the request *means* to the session that owns it.

---

## Acceptance run — 2026-08-15

All three design scenarios, live, through the Raycast script in a bare environment — the script leg, entered as text. The hotkey-and-dictation leg in front of it is the one part still unexercised, because it belongs to the owner.

| Step | Result | Time | Target |
|---|---|---|---|
| `bob doctor` | 8/8 green | 9.5 s | — |
| **S/A** new work → project placement → spoken result | new session in `~/dev/website`, spoke its answer | ack **7.4 s**, result +16 s | ack ≤ ~5 s |
| **S/B** follow-up with no self-contained meaning | continued the same session, which resolved "those" from its own context | **17.1 s** to speech | ≤ ~10 s |
| **S/C** content match to a gc-stopped session | revived and answered from full context | **28.6 s** to speech | ≤ ~10 s |
| Nonsense request | model-generated spoken question, pool untouched (8 → 8 sessions) | — | — |
| Routing regression table, `--live` | 6/6 vs `claude-opus-5`, prompt `2026-08-15.2` | 31 s | — |
| Unit + integration suite | 338 pass, 0 fail | 11 s | — |

**Where the time goes, and what to do about it.** The acknowledgement is ~7 s, not the ~5 s
target: roughly 4 s of routing decision, 2 s of actually speaking the sentence (playback is
awaited, so the ledger cannot claim something you never heard), and ~1 s of process start. The
S/B and S/C figures are dominated by the session's own turn — the tool call and its `bobsay` —
and S/C additionally relaunches a stopped process.

This is exactly the evidence the design deferred the model choice to: `router_model` starts at a
capable tier deliberately, and **downscaling is a decision to make on a week of decision-log
data**, not on one afternoon. If routing quality holds, a faster tier takes ~4 s out of every
acknowledgement.

Spike baselines for comparison: warm loop 2–3 s, fresh session ~3 s. Nothing here is worse than
2× a comparable baseline once the session's own work is separated from the bridge's.

---

## Reach-backs are a signal, not just a feature

`bob log --reachbacks` lists the utterances that went back to a session older than the routing
candidate window. A run of them to the same transcript means value is stranded there that should
have been produced into files instead — and that is a hardening trigger, not a compliment to the
router.

## A full session is not a place to put more work

A session continued day after day fills up, and nothing in this path was compacting it: Claude
Code's autocompact is off machine-wide, and Omnigent's cold-resume replays the whole history. A
recurring workflow routed with *"run it again"* therefore grows monotonically until a turn dies
on **Prompt is too long** — which is exactly how one of mine died on 2026-08-30, at 174,542 of
200,000 tokens.

So a `continue` is now measured before it is delivered. Omnigent already publishes each session's
fill and its **own** window on the session list the router reads anyway, so this costs no extra
request — and the window travels per session because it genuinely differs: two live sessions
reported 1,000,000 and 200,000 on the same afternoon. The candidate list the router sees carries
the number as a percentage, and *unknown* is rendered as itself, never as 0%, so an unmeasured
session cannot read as the roomiest one on the list.

What happens next depends on a judgment only the model can make: is this request an **invocation**
— it starts the work over and would make sense spoken into an empty session — or a **follow-up**,
which means nothing outside the conversation that already holds its subject?

- Under 60% full: nothing happens. Most sessions live here.
- 60–75%: an invocation is born fresh in the same workspace, carrying one line naming the run it
  follows. A follow-up is delivered untouched.
- 75% and above: an invocation still moves; a follow-up is delivered, but the session is asked to
  compact first so the request arrives to a context that can hold it.

The asymmetry is the point. An invocation carries its own subject and loses nothing by moving,
while a follow-up answered in a fresh session is a *wrong* answer rather than a slow one — so
when the classification is uncertain the request is compacted rather than moved. A pause is
recoverable; an answer to a question nobody asked is not.

The ack says which happened, and the decision log records the measurement together with **the
branch that was rejected**, stored as an address rather than as prose. That is what makes *"ne,
inkább a régiben"* work: the alternative is already executable, so a change of mind routes
through the same correction machinery as any other, instead of starting a fresh negotiation.

Compaction is asked for and not waited on. The control event returns on delivery in under half a
second, and the request posted straight after waits in Claude Code's own composer queue until
compaction ends — measured 2026-08-30: a message posted 0.47 s after the request sat through a
two-minute compaction and then answered correctly against a context that had gone from 81% to
25%. Whether the compaction *finished* is a different question, and the answer arrives too late
to hold a router process open for, so a detached watch asks it instead: it looks at 90 seconds
and again at three minutes — a near-full compaction was measured still running at one — and it
judges by whether the token count actually came down, which is the one thing a status field
cannot fake. Silent on success. On failure it says so in one sentence that offers the rejected
branch, so answering it routes like any other correction. Either way the outcome is written to
the decision log: a silent success and a silent bug must not look the same.

The thresholds are deliberately well under the wall. The usable ceiling is about 90% of nominal —
Claude Code reserves the top for the answer itself, and says so in the pane ("81% context …
Context low (9% remaining)") — and the session that died did so at 87.3%.

## A session that stops to ask is not a place to send a spoken request

Every session this bridge creates is born with `--permission-mode bypassPermissions` (D10): a
spoken request runs unattended or it does not run at all. But the router can `continue` into a
session the bridge did **not** create — one born in the Omnigent web UI, whose launch args carry
no mode. Cold-resumed, such a session comes up in Claude Code's default mode and parks on its
first permission prompt, silently, while the ack has already told you it is running. Measured
2026-08-31, on the first voice `continue` into a UI-born session: the daily inbox routine, parked
on an approval nobody was watching for.

The mode cannot be switched programmatically on a live session — `--permission-mode` is
launch-only, and Omnigent's own shift+tab cycle excludes bypass ("only joins it when launched
into") — so the guard does not try. Before a `continue` is dispatched, the target's launch args
are read off its snapshot (null for a UI-born session, measured live), and a target that would
stop to ask is handled on the same asymmetry the saturation ladder stands on:

- an **invocation** is diverted to a fresh session in the same workspace — bypass-born by
  construction, and the ack says why;
- a **follow-up** is parked: nothing is dispatched, and the warning is the whole spoken answer,
  because a follow-up delivered anyway would be exactly the silent stall the guard exists to
  prevent. What happens next — a fresh session by voice, or the prompt answered at the
  computer — is yours to pick.

A park is a held request, not a dead end. The next routing sees what was held, where it was
headed, and the question that was asked, so "new session" on its own is enough to release it —
the words the warning itself offers. That answer is usually a fragment carrying no subject
("start it in a new session"), and until the park became a fact the router could see, such a
fragment arrived as a fresh request with nothing to be about: measured 2026-08-31, four minutes
after the guard went live, when a mis-transcribed answer routed as a search for a session that
did not exist. The park is derived from the decision log like everything else here, expires with
the follow-up window, and — unlike the barge-in bias — survives an unrelated request in between,
because someone answering a different question does not close an open one. A decision that
answers it says so, and the log records which park it answered.

A divert is also a permission widening: the fresh session runs unattended where the old one
would have asked. So it is bounded to the placements the router may offer at all (a direct child
of the projects root, or home); outside that bound the guard parks rather than widens, whatever
kind the request was. An unreadable snapshot changes nothing — the guard acts on a measurement,
never on the absence of one — and the decision log records every intervention with the session
it kept the request away from, alongside `decision_as_routed`: what the model actually answered
before the rewrite replaced it. Without that field a park's entry reads as a bare `clarify` and
has lost the `request_kind` the branch turned on, so the log cannot say why a request parked
rather than diverted — a question first asked of a live log on 2026-08-31, and answerable then
only by re-querying the pool for a workspace.

## A session parked on its own question takes the spoken answer as the answer

A session that asks with `AskUserQuestion` speaks the question first (C6) and then parks on the
dialog. The spoken reply cannot reach it as a message: Omnigent will not type into a pane with a
pending question, and holds the message in `pending_inputs` until someone clears the dialog by
hand. Measured 2026-10-10 on two real sessions — one answer waited 32 minutes, and arrived only
after the dialog was cancelled at the computer.

So before a `continue` is dispatched, the router reads the target's snapshot, and when an
`AskUserQuestion` elicitation is pending it **answers the dialog** instead of posting: the routed
message (metadata block included, so the session keeps speaking) becomes the answer to the first
question, and any further question points back to it. Free text outside the offered options is
accepted, and the model reads it as *"The user answered: …"* with Claude Code's own instruction
to follow what was actually said. Approval elicitations are left alone — answering those by voice
is a separate, still-open question. An unreadable snapshot falls back to posting.

Two limits come with it. The answer is keyed to the question the dialog asked, while the person
heard a spoken summary of it — if a reply is ever misread because the two differed, the fallback
already measured is declining the dialog with the reply as feedback, which frames it explicitly
as a spoken answer; the decision log's `delivery: "answer"` is how such a case is found. And the
server accepts the answer even if the dialog was answered at the computer a moment earlier, so a
reply racing a hand-given answer is lost silently; the window is the few milliseconds between
reading the snapshot and answering. An answer never queues, so it has no `pending_id`, and a
later correction treats it as what it is — part of a turn that was already running.

## A question that belongs nowhere is answered directly

"Sorold föl Magyarország megyéit" needs no session, file or tool, yet as an ordinary routing it
cost a decision, a session birth and a session answer — about 20 s to first audio. The quick path
(C8) answers such orphan questions before the router model is asked, in three stages:

1. **Code gate.** A parked request, a pending visual or a clipboard capture means the utterance
   is about something in flight: skipped. A fresh barge-in is not a skip — a short tap means
   "stop talking", and the next sentence is as often unrelated as about the answer cut off — so
   the classifier decides, with the interrupted session on its candidate list. A leading
   *gyors válasz* / *gyorsválasz* / *quick answer* (with `:`, `,` or `.` after it, or none)
   forces the quick path past the classifier and wins over a park — though not over a visual,
   since the answerer sees words only.
2. **Jev gate.** One call to TypeSafe System One with the router's own context and eight frozen
   questions, 1.5 s budget, no retry; it opens only on a clear pass. The key is
   `TYPESAFE_API_KEY` from the environment or `~/.config/bob/typesafe.env`, because PTT starts
   `bob route` with a bare environment.
3. **Answerer.** `quick_answer_model` (Sonnet 5.5) through the router's own launcher, shown only
   the stripped question and the date, 20 s budget. It replies `ROUTE` when the answer would need
   a file, a session, the screen, a tool or the person's own data.

An answer is spoken as it is, with no prefix (one that arrives in seconds is recognisably a
quick answer), and logged as a sessionless `answer` entry; nothing is created or posted. Every non-pass — a closed gate, a
classifier error or timeout, `ROUTE`, an answerer failure — goes on to the router as if the quick
path had never run, with `quick.outcome: "routed"` and the reason on the ordinary entry.

## Known platform quirks

The last two are llmp-specific and matter only if you route Claude Code auth through a proxy
(see [step 8](#8-optional-routing-auth-through-a-proxy-llmp)) — but the shape of the failure is
worth reading either way, because it is what a healthy-looking pool of dead sessions looks like.

- **`session.status` SSE payloads are inconsistently shaped** (data-wrapped vs flat) and a stray
  `response.completed` can appear at turn start. The client parses defensively; we do not consume
  SSE at all — the router exits after dispatching and the session speaks for itself.
- **Built-in agent ids are not stable across server restarts.** Sessions from before a restart
  reference an agent id `/v1/agents` no longer lists, so the router resolves the claude-native
  agent by harness at spawn time and never from a stored id.
- **`pending_elicitations_count` did not reflect a visibly pending approval card** (observed
  2026-08-14). Reported upstream; nothing of ours depends on it. A session parked on an
  `AskUserQuestion` dialog also reports `running`, not `waiting` (measured 2026-10-10) — the
  snapshot's `pending_elicitations` list is the only place the dialog shows.
- **A sleeping session answers `/compact` with success and does not compact.** The compact
  control event relaunches a stopped session's pane, but a pane comes back *empty* — history
  replays on the first message, not at launch — so Claude Code answers "Not enough messages to
  compact" while the API still returns 200. Measured 2026-08-30, both ways on one session: asleep
  it declined, awake it compacted. This is not a corner case, because `bob gc` stops sessions
  idle for three hours, so a saturated recurring-workflow session is more likely asleep than
  awake when the next request for it arrives. The router therefore checks the target's liveness
  before compacting and asks you which of the two remaining options you want, rather than
  delivering a request onto a context that was never made room in.
- **Inherited environment belongs to the launcher, not the machine.** Where Claude Code's
  subscription auth arrives through a local proxy, that proxy's environment is injected by
  whoever starts it. Plain `claude` is then authenticated in a terminal and *not logged in* under
  Raycast or launchd — which is precisely where the router runs. The router detects `llmp` on
  PATH and uses `llmp claude` when it is there; `bob doctor`'s **router** check exercises the
  real decision call, so this can never fail silently again.
- **An llmp launch token belongs to a *process*, and dies with it.** llmp revokes a token the
  moment the process it was minted for exits (audit reason `process_gone`). A long-lived daemon
  started from something short-lived — which the Omnigent server always is — therefore ends up
  holding a dead token and handing it to every session it spawns. Measured 2026-08-14: server up
  at 20:06:53, its token revoked at 20:09:35, and for two days after that every spawned session
  answered 401 while the pool looked perfectly healthy. Fixed by spawning through
  [`omnigent/claude-llmp`](omnigent/claude-llmp) so each session is its own llmp launch with its
  own token — which is also what makes llmp's per-session binding, and switching subscriptions
  behind running sessions, work at all. `bob doctor`'s **spawn** check is what catches a
  regression here.

## Deliberately not built

Approval routing over a chat channel (the MVP relies on the Omnigent desktop app), stop-hook
enforcement of C6 (only if silent finishes recur), an FTS index over transcripts (only if peeks
become frequent or slow — the decision log measures this), and Codex sessions (the router can
address them; the conventions are Claude-side). The PTT capture left this list on 2026-08-16 —
it is built, as Hammerspoon hold-to-talk + Scribe rather than the Whisper API
([`hammerspoon/README.md`](hammerspoon/README.md) says why).

Two deferrals from the saturation guard (2026-08-30). A **fresh-session-safety analyzer** — a
skill that reads one workflow skill and answers "if the guard diverted its next invocation to a
fresh session, what would it need to know that lives only in the transcript?"; on-demand, never
scheduled, because the owner judges most current workflows already externalize their state and
the guard's own diversions test the rest for free. And **lineage resolution** — diversion
creates session generations, and the decision log already records predecessor → successor in
the handoff; the missing half is downranking superseded generations in the candidate list so a
follow-up cannot land on stale state. Built only when a stale-generation misroute actually
happens: per the rule above, the misroute becomes a routing-table row first.

## Development

```bash
bun test                                              # unit + live-server integration
bun run typecheck
BOB_ROUTING_LIVE=1 bun test test/router/routing-table.test.ts   # manual: routing vs the real model
```

The integration tests skip cleanly when Omnigent is down. The live routing table is **manual by
design** — run it at acceptance and after any prompt edit, never in CI; a row fails only if it
fails twice consecutively, because one unlucky sample from a non-deterministic model is not a
regression. When routing goes wrong in real use, the misroute becomes a new row in
`test/router/routing-table.ts` first, and the fix second.

## License

MIT — see [`LICENSE`](LICENSE).


### Sentence playback latency

`bun run build:player` builds the small macOS AVAudioEngine helper in
`src/say/native-player/`. Rebuild it after updating its Swift source. Bob say owns
one helper for each invocation and keeps the output device open between sentences.
Separate calls with the same `--answer` id still have separate helpers.
The helper acknowledges `dataPlayedBack`, so the spoken ledger and resume cursor
still advance only after a complete sentence has reached the output device.
SIGINT/SIGTERM cleanup kills the owned helper; a parent-watch also stops it after
a hard-killed parent. EOF or answer completion ends the process; it is not a daemon.
If the helper is absent, Bob say warns and uses the older `afplay` path.

The trailing-silence trim keeps a 200 ms breath. This replaces the accidental
1.3–1.7 second gaps caused by reopening/draining `afplay` for every sentence.
User-requested audio jobs should not run with launchd `ProcessType=Background`:
that scheduling class adds observable playback latency. The inbox summary worker
uses `Interactive`; queue polling and resume semantics remain unchanged.
