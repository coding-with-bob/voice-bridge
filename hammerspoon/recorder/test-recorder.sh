#!/bin/bash
# Contract tests for heybob-rec, the native capture that replaces ffmpeg avfoundation.
#
# The tests run the recorder THROUGH HAMMERSPOON on purpose. Microphone access is a TCC
# grant held by Hammerspoon; a binary spawned from a terminal inherits that terminal's
# grant instead, and this machine's terminal is denied. Running here the same way
# production runs it also means the tests exercise the real spawn path, not a lookalike.
#
# Usage: bash test-recorder.sh [path-to-binary]

set -uo pipefail
BIN="${1:-$HOME/dev/hey-bob/hammerspoon/recorder/heybob-rec}"
TMP="$(mktemp -d)"
WAV="$TMP/take.wav"
PASS=0
FAIL=0

cleanup() { hs -c 'if heybobRecTest and heybobRecTest.task then heybobRecTest.task:terminate() end' >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT

ok()   { PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL %s\n     %s\n' "$1" "${2:-}"; }

# Start the recorder under Hammerspoon; stdout/stderr are captured into a global so a
# failure to open the device is visible to the assertions rather than lost.
rec_start() {
  hs -c "heybobRecTest = { out = '', done = false, code = nil }
         heybobRecTest.task = hs.task.new('$BIN', function(c, so, se)
           heybobRecTest.done = true; heybobRecTest.code = c
           heybobRecTest.out = (so or '') .. (se or '')
         end, { '$WAV' })
         heybobRecTest.task:start()" >/dev/null 2>&1
}
rec_pid()  { hs -c 'print(heybobRecTest.task:pid())' 2>/dev/null | tail -1 | tr -d "[:space:]"; }
rec_done() { hs -c 'print(tostring(heybobRecTest.done))' 2>/dev/null | tail -1 | tr -d "[:space:]"; }
rec_code() { hs -c 'print(tostring(heybobRecTest.code))' 2>/dev/null | tail -1 | tr -d "[:space:]"; }
rec_out()  { hs -c 'print(heybobRecTest.out)' 2>/dev/null | tail -5; }
size_of()  { stat -f%z "$1" 2>/dev/null || echo 0; }

echo "heybob-rec contract tests"
echo "binary: $BIN"
[ -x "$BIN" ] || { echo "  FAIL binary not found or not executable"; exit 1; }

# --- T1: the file grows while recording -------------------------------------------
# The Hammerspoon watchdog declares a dead capture from file size alone, so growth
# during the take is a hard contract, not an implementation detail.
echo "T1: file grows during capture"
rec_start
sleep 1.0
S1=$(size_of "$WAV")
sleep 1.0
S2=$(size_of "$WAV")
[ "$S1" -gt 0 ]   && ok "wrote bytes within 1s (got $S1)"          || bad "no bytes after 1s" "$(rec_out)"
[ "$S2" -gt "$S1" ] && ok "kept growing (1s=$S1 2s=$S2)"           || bad "file stopped growing" "1s=$S1 2s=$S2"

# --- T2: SIGINT stops it promptly and cleanly --------------------------------------
echo "T2: SIGINT stops promptly with exit 0"
PID=$(rec_pid)
kill -INT "$PID" 2>/dev/null
STOPPED=""
for i in $(seq 1 20); do
  sleep 0.1
  [ "$(rec_done)" = "true" ] && { STOPPED=$i; break; }
done
[ -n "$STOPPED" ] && ok "exited within $((STOPPED))00ms of SIGINT" || bad "still running 2s after SIGINT" "$(rec_out)"
[ "$(rec_code)" = "0" ] && ok "exit code 0"                        || bad "exit code $(rec_code)" "$(rec_out)"

# --- T3: the finished file is a valid 16 kHz mono 16-bit PCM WAV --------------------
# Two consumers depend on this exact shape: ElevenLabs Scribe, and the byte-per-second
# arithmetic the take log uses to report audio_seconds.
echo "T3: output format contract"
python3 - "$WAV" <<'PY'
import struct, sys
p = sys.argv[1]
d = open(p, "rb").read()
def chk(cond, label, detail=""):
    print(("  ok   " if cond else "  FAIL ") + label + ("" if cond else "\n     " + detail))
    return cond
fails = 0
fails += not chk(d[0:4] == b"RIFF" and d[8:12] == b"WAVE", "RIFF/WAVE container", repr(d[0:12]))
riff = struct.unpack("<I", d[4:8])[0]
fails += not chk(riff == len(d) - 8, "RIFF size field matches file", f"field={riff} expected={len(d)-8}")
off, fmt_seen, data_seen = 12, False, False
while off + 8 <= len(d):
    cid = d[off:off+4]; csz = struct.unpack("<I", d[off+4:off+8])[0]
    if cid == b"fmt ":
        fmt_seen = True
        f, ch, sr, br, ba, bits = struct.unpack("<HHIIHH", d[off+8:off+24])
        fails += not chk(f == 1, "PCM format tag", f"got {f}")
        fails += not chk(ch == 1, "mono", f"got {ch} channels")
        fails += not chk(sr == 16000, "16000 Hz", f"got {sr}")
        fails += not chk(bits == 16, "16-bit samples", f"got {bits}")
        fails += not chk(ba == 2, "block align 2", f"got {ba}")
        fails += not chk(br == 32000, "byte rate 32000", f"got {br}")
    if cid == b"data":
        data_seen = True
        fails += not chk(csz == len(d) - (off + 8), "data size field matches payload",
                         f"field={csz} actual={len(d)-(off+8)}")
        fails += not chk(csz > 16000, "at least 0.5s of audio captured", f"{csz} bytes")
        pay = d[off+8:off+8+csz]
        fails += not chk(len(set(pay[:4000])) > 4, "samples vary (not a constant/dead stream)",
                         f"{len(set(pay[:4000]))} distinct bytes in first 2000 samples")
        break
    off += 8 + csz + (csz & 1)
fails += not chk(fmt_seen and data_seen, "has fmt and data chunks")
sys.exit(1 if fails else 0)
PY
if [ $? -eq 0 ]; then PASS=$((PASS+9)); else FAIL=$((FAIL+1)); fi

# --- T4: a missing output path fails loudly and fast, never hangs -------------------
# The whole point of this replacement: the old recorder could block forever on a device
# it could not open. Any failure must be fast and non-zero, never a hang.
echo "T4: unwritable path fails fast, non-zero"
WAV="/nonexistent-dir-$$/take.wav"
rec_start
FAST=""
for i in $(seq 1 30); do
  sleep 0.1
  [ "$(rec_done)" = "true" ] && { FAST=$i; break; }
done
[ -n "$FAST" ] && ok "exited within $((FAST))00ms" || bad "hung on an unwritable path" "$(rec_out)"
C=$(rec_code); [ "$C" != "0" ] && [ -n "$C" ] && ok "non-zero exit ($C)" || bad "expected non-zero exit, got '$C'" "$(rec_out)"

echo
echo "passed: $PASS   failed: $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
