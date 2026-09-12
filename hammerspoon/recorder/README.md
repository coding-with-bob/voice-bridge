# `heybob-rec` — the PTT capture

A single-purpose recorder: it captures the system default input device until it is signalled,
then leaves a 16 kHz mono 16-bit PCM wav at the path given as its only argument.

```bash
heybob-rec /path/to/take.wav      # records until SIGINT/SIGTERM, then exits 0
```

Silent on success. Every failure is one line on stderr and a non-zero exit, and no failure
blocks — which is the whole point of it existing.

## Why it exists

The push-to-talk entry used to record with `ffmpeg -f avfoundation -i :default`. On roughly
one take in ten that capture failed in a way that was expensive to even notice:

| | |
|---|---|
| Dispatched takes logged since 2026-08-17 | 185 |
| Takes that died at exactly 130 534 bytes with exit 9 | 19 |

Always the same byte count, so this was one deterministic fault, not the intermittent
"heisenbug" the first investigation assumed. What happened, from the stderr that the take
log only started keeping on 2026-09-06: ffmpeg's avfoundation input negotiated a **24-bit**
sample format against a device that offers 32-bit float, decoded the stream as garbage, and
stopped mid-take. It then ignored its SIGINT and had to be SIGKILLed, and the fragment it
left behind was transcribed — into a plausible English sentence nobody had said, which the
router then had to make sense of.

There is no way to pin the format from outside: the avfoundation demuxer exposes
`pixel_format` for video and nothing at all for audio. Replacing the recorder was the only
lever that reduced the failure rate rather than merely detecting the failure.

Here the conversion is explicit. Whatever native format the device reports, `AVAudioConverter`
takes it to exactly the one format downstream expects, so there is nothing left to negotiate.

## The contract

Four properties, all of them load-bearing upstream, all covered by `test-recorder.sh`:

- **The file grows while recording.** Every converted buffer is written straight to the
  descriptor. The Hammerspoon watchdog decides a capture is dead from file size alone, so
  growth is part of the interface, not an implementation detail.
- **SIGINT stops it promptly, exit 0.** Measured at well under 100 ms. The signal is handled
  on a dispatch source rather than the audio thread, so a capture that has stalled can still
  be ended cleanly — exactly what ffmpeg could not do.
- **The output is canonical.** A 44-byte header, `fmt` then `data` and nothing between, with
  both size fields patched on close. ffmpeg wrote 78 bytes here because it inserted a
  `LIST`/`INFO` chunk, which had quietly broken an "is there any audio" test upstream.
- **A failure is fast and loud.** An unusable device or an unwritable path exits non-zero
  within ~100 ms. It never blocks, because a silent hang is what made the old failure costly.

## Build

```bash
hammerspoon/recorder/build.sh
```

Needs only the Command Line Tools `swiftc`; there is no package manifest and no dependency
beyond the system AVFoundation. The binary is written next to its source, where
`heybob-ptt.lua` expects it.

## Test

```bash
bash hammerspoon/recorder/test-recorder.sh
```

The tests drive the binary **through Hammerspoon**, and that is deliberate twice over.
Microphone access is a TCC grant held by Hammerspoon; a binary spawned from a terminal
inherits that terminal's grant instead, and on this machine the terminal is denied — so
tests run from a shell would fail for a reason that has nothing to do with the recorder.
Running them through the same spawn path production uses also means they exercise the real
thing rather than a lookalike.

## Measured against what it replaced

Both recorders, alternating runs through the same Hammerspoon spawn path, 2.5 s takes:

| | time to first audio byte | audio captured |
|---|---|---|
| ffmpeg | 0.82 / 0.76 / 0.80 s | ~49 KB |
| heybob-rec | 0.80 / 0.86 / 0.90 s | ~55 KB |

Startup is the same, so the ~0.8 s before the first sample is CoreAudio starting the device,
not something either recorder can avoid. It matters for a different reason: a take shorter
than about a second holds far less speech than the hold time suggests, which is worth
remembering when a short take transcribes into nonsense.

## What this does not fix

A device that disappears mid-take still ends the capture — the Studio Display microphone
re-enumerates (its CoreAudio device id was observed changing from 125 to 129 between
sessions), and no recorder can capture from a device that is gone. That case is now handled
rather than hidden: the watchdog in `heybob-ptt.lua` cancels the take audibly and the log
says `stalled`. The claim here is narrower than "capture cannot fail" — it is that the
specific 10% format-negotiation fault is gone, and that whatever remains announces itself.
