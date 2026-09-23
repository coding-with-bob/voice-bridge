# Entry: Hammerspoon push-to-talk (PTT v2)

The one-gesture voice entry: **hold Globe+Ctrl+Alt, speak, release.** Hammerspoon records
while the chord is held and hands the finished wav to `bob dictate`, which transcribes it with
ElevenLabs Scribe and runs the same route pipeline the Raycast entry uses. Esc while holding
cancels. A modifier chord on purpose: modifiers type nothing on their own, so the gesture can
never collide with an app shortcut, and releasing *any* one of the three keys ends the take.

**The same chord is the interrupt.** Press it while Bob is talking and the answer stops at once
— no second shortcut to learn — and the queue stays quiet until the router has acknowledged what
you said instead.

This exists because the Raycast+Monologue entry is a four-step gesture, and because the two
alternatives fail for a specific reason: a Raycast extension cannot see a key release at all,
and silence auto-stop cuts exactly where a non-native speaker pauses to think. Under a held
key, pauses are free.

## Install

1. `brew install --cask hammerspoon` (already present if this machine ran the setup once).
2. Build the recorder: `hammerspoon/recorder/build.sh`. It needs only the Command Line Tools
   `swiftc`, and the binary must exist before the first press — the PTT names it explicitly
   if it is missing rather than looking like a dead microphone.
3. Symlink the module and require it:
   ```bash
   mkdir -p ~/.hammerspoon
   ln -sf ~/dev/hey-bob/hammerspoon/heybob-ptt.lua ~/.hammerspoon/heybob-ptt.lua
   grep -q hs.ipc ~/.hammerspoon/init.lua 2>/dev/null || echo 'require("hs.ipc")' >> ~/.hammerspoon/init.lua
   grep -q heybob-ptt ~/.hammerspoon/init.lua 2>/dev/null || echo 'require("heybob-ptt")' >> ~/.hammerspoon/init.lua
   ```
   `hs.ipc` is not part of the PTT — it opens the message port the `hs` CLI needs, so the
   config can be reloaded and inspected from the terminal (`hs -c "hs.reload()"`) instead of
   relaunching the app.
4. Launch Hammerspoon and grant the two permissions it asks for, both one-time:
   **Accessibility** (the event tap that sees the key) and **Microphone** (the recorder it
   spawns captures under Hammerspoon's identity — the grant belongs to the parent process,
   not to the binary, which is why rebuilding the recorder never re-prompts). Enable
   *Launch Hammerspoon at login* in its preferences.
   Visual takes additionally need **Screen Recording** for Hammerspoon. The first explicit
   Right Option+B press requests this grant and stops before recording if it is absent.
   Grant it in System Settings → Privacy & Security → Screen & System Audio Recording,
   then restart Hammerspoon if macOS asks.
5. The ElevenLabs key in the Keychain must carry the **speech_to_text** permission — a scoped
   key minted for TTS alone gets a loud 401 naming exactly this. Fix it in the ElevenLabs
   dashboard (API Keys → edit → enable Speech to Text), no code change needed.

## The flow

**Hold → speak → release.** Nothing opens and nothing needs closing: a small on-screen alert
shows while the microphone is live, the router speaks its acknowledgement a few seconds after
release, and the session speaks its answer when the work is done. Thinking pauses mid-utterance
cost nothing — recording follows the chord, not the sound.

- **Pressing the chord fires `bob hush` first** (fire-and-forget — the recorder never waits on
  it): whatever is playing stops, the queue pauses, and what went unheard is written down.
- **Esc while holding** cancels the recording; nothing is dispatched — and `bob resume` lifts the
  pause immediately, so queued speech does not wait out the marker's deadline. The same applies
  to every other take that ends without a dispatch: a fat-finger release, and a dead capture.
- **Releases under 0.25 s** are dropped as fat-fingers.
- **120 s cap** as runaway protection — a held key is not a stuck key; hitting the cap
  dispatches what was recorded rather than erroring.
- **A recorder that ignores its stop signal is force-killed after 2 s.** `heybob-rec` answers
  its signal from a dispatch source rather than the audio thread and stops in well under
  100 ms, but the escalation stays: a capture blocked inside CoreAudio is still possible, and
  while a recording is "live" the Esc tap swallows every Esc on the machine — so a stuck take
  must never outlive its stop by more than the grace period.
- The last recording is kept at `~/bob/state/ptt-last.wav` until the next press — it is the
  debug artifact when a transcription looks wrong (`bob dictate --stt-only` replays it).
- **A capture whose wav stops growing for 2.5 s is declared dead on the spot** — alert,
  Basso, take cancelled — instead of letting the speaker finish a question into a dead
  microphone. The recorder writes every buffer straight to the descriptor, so a live mic
  grows the file well inside a second, and PCM grows on silence too, so a thinking pause
  never trips it. The check runs every 0.5 s for the whole hold, not once at the
  start, because the failure has two shapes: **dead-air** (2026-08-16: AVCaptureSession
  running, CoreAudio IO started, and still zero frames reached the recorder) and **stalled**
  (2026-09-06: 4 s of frames out of a 39 s hold, then nothing — ffmpeg ignored its SIGINT,
  was SIGKILLed, and the 4 s fragment was transcribed into a sentence nobody had said).
  Replacing ffmpeg removed the fault behind both; the check stays because a device can still
  go away mid-take. See `recorder/README.md`. A stall names the seconds it did capture, so the speaker knows how much to repeat.
  A cancel from the health check is never downgraded by the release that follows it.
- **Every take is logged** to `~/bob/logs/ptt.jsonl`: outcome (`dispatched` / `empty` /
  `dead-air` / `stalled` / `cancelled` / `too-short` / `no-recorder`), hold duration, wav size and the
  seconds of audio it holds (the two side by side are the health signal), recorder exit code,
  and the tail of the recorder's stderr for every failure and for any dispatched take that
  did not exit the ordinary way (0 after a handled SIGINT). The log exists because the
  2026-08-16 empty take left no evidence at all; the next one will name its cause.
- **Scripted takes** for reproducing capture failures without a hand on the chord:
  `hs -c "heybobPtt.start()"`, then `hs -c "heybobPtt.stop(true)"` (cancel) or
  `heybobPtt.stop(false)` (release). Freezing the recorder mid-take with
  `kill -STOP $(hs -c "print(heybobPtt.pid())")` reproduces the stall exactly as observed
  (exit 9, SIGINT ignored) and is how the watchdog was verified.

## Visual voice takes

On this machine Raycast maps **right Option** to Hyper (Ctrl+Alt+Cmd+Shift). Press
**right Option+B** to start the microphone and the macOS region selector. Release the
keys, drag a region, and continue speaking. The image is frozen when the selection
finishes. An on-screen alert confirms that the image is ready. Press the original
**Globe+Ctrl+Alt** chord once to stop and route the take. Its release is ignored, so
it cannot start an accidental audio-only take. Esc cancels the whole take. Ending
before selecting a region also cancels it; no text-only request is sent.

The selected image is placed on the general macOS clipboard by `screencapture -i -c`.
The route model sees only the transcript and a flag that an image exists; image pixels
never enter the router prompt or Hey Bob's logs. Before and after transcription and
at dispatch, `bob dictate` checks the clipboard generation and image presence. The
destination session receives a delimited transport note telling it to run
`bob image-check <count>`, **inspect the clipboard image first**, and then follow the
spoken instruction. A request that needs routing clarification keeps its image marker
through the answer and any further clarification; unrelated speech does not inherit it.
The pending request expires with the follow-up window, and a newer visual capture
supersedes it. If another copy or a
later visual take replaced the image while its message was queued, that check fails
and the session must ask for a fresh take. This is a protocol check, not an atomic
image attachment: a session that ignores the note, or a clipboard change between its
check and image read, remains a limitation of this first version. A canceled take
clears its own image only if the clipboard still holds that image; it never clears
something the user copied afterwards. A successful image stays on the clipboard
until replaced.

Visual takes create a separate temporary WAV for each recording; the dispatch script
removes it after `bob dictate` exits. Screenshots are not written to Hey Bob files.
The PTT log records each take's mode and clipboard generation, never image pixels.
macOS clipboard managers, the destination session's own tools, and provider transcript
retention are outside this guarantee.

## Configuration

Top of `heybob-ptt.lua`: `PTT_CHORD` (which modifiers make the gesture — valid names are
`fn` for the Globe key, `ctrl`, `alt`, `cmd`, `shift`), `MAX_SECONDS`, `MIN_SECONDS`, and
`RECORDER` (where the capture binary lives). The recording device is the system default
input, so switching microphones needs no config here. After any edit: Hammerspoon menu → *Reload Config*.

One system-side note: the Globe key's *solo* action (emoji picker / input-source switch) is
untouched by the chord, but if a slow chord press ever triggers it, set the key to
*Do Nothing* under System Settings → Keyboard → "Press 🌐 key to".

## When it goes wrong

Same contract as the Raycast entry: success is silent (you heard the acknowledgement), silence
is a non-event, and a failure raises a macOS notification with the reason — a 401 names the
key permission, "no audio" names the microphone grant, a routing error is `bob doctor`'s
department. `bob log` shows the decision that was (or was not) made.

## The environment trap, again

Hammerspoon launches tasks with a minimal environment, exactly like Raycast and launchd — the
launcher owns the environment, not the machine. So `heybob-ptt.lua` uses absolute paths only,
and `heybob-ptt.sh` exports the same explicit PATH as `raycast/heybob.sh`, for the same
reasons documented there (including `llmp claude` and `/usr/sbin` for `lsof`).

## The daily state backup (`heybob-backup.lua` + `backup-bob-state.sh`)

Hammerspoon also carries a second, unrelated job: a daily snapshot of the state home
(`BOB_HOME`, or `~/bob` if unset) into `iCloud/Backup/hey-bob-state/`. What it protects is
the spoken ledger and the logs — runtime data that is deliberately gitignored, and that
nothing else on this machine backs up. The
ledger is the router's long-term memory: it is what lets an utterance reach back to "that
subtitle thing from July".

It lives here rather than in launchd because of a measured macOS restriction (2026-08-18):

| Who runs it | reads iCloud | writes iCloud |
|---|---|---|
| a terminal-descended process | yes | yes |
| **a launchd agent** | **no** — "Operation not permitted" | yes |
| Hammerspoon, and processes it spawns | yes | yes |

macOS asks the *person* for iCloud access in a dialog. A scheduled agent has nobody to ask,
so the system denies it silently — and while it may still write, it cannot list what it
already wrote, which is enough to break any backup that prunes or verifies. Hammerspoon was
granted the permission once, and its child processes inherit it.

The schedule is an hourly *check*, not an alarm clock: the script skips while a snapshot
younger than 20 hours exists, so a machine asleep at any given hour costs nothing. Retention
keeps the newest 14. `.git` is excluded (already on the private GitHub remote and in a `gbb`
bundle, and a half-synced object store is a broken repo); `state/` is excluded as scratch.

Run it by hand with `bash hammerspoon/backup-bob-state.sh --force`, or through Hammerspoon
with `hs -c "heybobBackupNow()"`. It logs every run to `~/Library/Logs/heybob-backup.log`.
