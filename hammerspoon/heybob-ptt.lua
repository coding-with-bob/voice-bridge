-- Hey Bob — push-to-talk entry (PTT v2).
--
-- Hold the PTT_CHORD modifiers together: recording starts. Release any of them:
-- recording stops and the utterance is dispatched through `bob dictate` (Scribe STT
-- → router → spoken acknowledgement). Esc while holding cancels. Pauses cost
-- nothing — the recording runs as long as the chord is held, which is the whole
-- reason this exists instead of silence detection.
--
-- This module is only the ear and the finger; everything downstream is the hey-bob
-- chain. The launcher owns the environment (the M5 lesson), so every path here is
-- absolute and the dispatch script exports its own PATH exactly like the Raycast entry.

-- The PTT gesture is a modifier chord: hold all of these together to record, release
-- any one of them to dispatch. Modifiers type nothing on their own, so the chord can
-- never collide with an app shortcut the way a regular key could. Valid names are the
-- ones hs.eventtap.event:getFlags() reports: fn (the Globe key), ctrl, alt, cmd, shift.
local PTT_CHORD = { fn = true, ctrl = true, alt = true }
-- Raycast Hyper Key maps right Option (HID 230) to these four modifiers here.
local VISUAL_CHORD = { ctrl = true, alt = true, cmd = true, shift = true }
local MAX_SECONDS = 120 -- runaway protection: a held chord is not a stuck one
local MIN_SECONDS = 0.25 -- below this it was a fat-finger, not an utterance
local KILL_GRACE = 2 -- seconds a recorder may outlive its SIGINT before SIGKILL
local DEAD_AIR_SECONDS = 2.5 -- with -flush_packets 1 data hits disk within ~1.5s of a live mic
local HEALTH_POLL_SECONDS = 0.5 -- how often the wav size is read while the chord is held
local NORMAL_EXIT = 0 -- heybob-rec's status after a handled SIGINT; anything else is worth its stderr
local WAV_HEADER_BYTES = 44 -- the canonical header heybob-rec writes, subtracted for the seconds count
-- "Does this take hold any audio" must not be asked as "is it bigger than one exact
-- header". ffmpeg's header was 78 bytes, not 44 — it inserted a LIST/INFO chunk — so the
-- old `size <= 44` test would have waved a header-only ffmpeg take through as if it held
-- sound. Any header we can receive sits far below this bound, real speech far above it.
local MIN_AUDIO_BYTES = 512
local WAV_BYTES_PER_SECOND = 16000 * 2 -- mono 16 kHz s16le, matching the recorder's output

local HOME = os.getenv("HOME")
-- Our own recorder, not ffmpeg: hammerspoon/recorder/README.md records the failure that
-- forced the change — ffmpeg's avfoundation input chose its own sample format, got it
-- wrong on roughly one take in ten, and then would not answer its SIGINT.
local RECORDER = HOME .. "/dev/hey-bob/hammerspoon/recorder/heybob-rec"
-- `bob`'s shebang is /usr/bin/env bun, and hs.task starts us with a minimal environment,
-- so the verb is invoked through bun by absolute path rather than through the wrapper.
local BUN = "/opt/homebrew/bin/bun"
local BOB = HOME .. "/dev/hey-bob/src/cli/bob.ts"
local DISPATCH = HOME .. "/dev/hey-bob/hammerspoon/heybob-ptt.sh"
local WAV = HOME .. "/bob/state/ptt-last.wav" -- kept until the next press: it is the debug artifact
local activeWav = WAV
local PTT_LOG = HOME .. "/bob/logs/ptt.jsonl"

local recorder = nil
local cancelled = false
local failure = nil -- "dead-air" | "stalled": the health check tripped, so the cancel is a failure, not a choice
local startedAt = 0
local lastWavBytes = 0
local lastGrowthAt = 0
local alertId = nil
local watchdog = nil
local healthTimer = nil
local killTimer = nil -- module-local on purpose: a timer held only by a closure gets GC'd
local visualTake = nil -- live visual take; image is held only in the general clipboard
local recordingVisual = false
local selectionTask = nil
local visualTriggerHeld = false
local inhibitPttUntilRelease = false
local stopRecording
local stopRequested = false
local activeImageCount = nil

local function clearOwnImage()
  if visualTake and visualTake.imageCount
    and hs.pasteboard.changeCount() == visualTake.imageCount then
    hs.pasteboard.clearContents()
  end
end

local function audioSeconds(wavBytes)
  return math.max(0, wavBytes - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND
end

local function notify(text)
  -- Basso on purpose: the 2026-08-16 empty-take incident was reported as "nothing
  -- happened" — a silent banner is invisible to someone waiting for a spoken reply.
  hs.notify.new({ title = "Hey Bob", informativeText = text, soundName = "Basso" }):send()
end

-- One JSON line per take. This log exists because the empty-take failure left zero
-- evidence: the recorder's stderr and exit code were discarded, so the only artifact
-- was a 0-byte wav. Never let a failed take be silent in the log again.
local function logTake(fields)
  fields.ts = os.date("!%Y-%m-%dT%H:%M:%SZ")
  fields.mode = fields.mode or (recordingVisual and "visual" or "audio")
  if fields.mode == "visual" and activeImageCount then
    fields.image_change_count = activeImageCount
  end
  fields.wav_bytes = hs.fs.attributes(activeWav, "size") or 0
  -- audio_seconds next to held_seconds is the health signal in one glance: the 2026-09-06
  -- stall (39 s held, 4 s of audio) hid in plain sight until someone divided the two.
  fields.audio_seconds = math.floor(audioSeconds(fields.wav_bytes) * 100) / 100
  fields.held_seconds = math.floor((hs.timer.secondsSinceEpoch() - startedAt) * 100) / 100
  local f = io.open(PTT_LOG, "a")
  if f then
    f:write(hs.json.encode(fields) .. "\n")
    f:close()
  end
end

-- Barge-in: pressing the chord while Bob is talking means "stop talking and listen".
-- Fired and forgotten — the recorder must never wait on it, because the first syllable
-- is already on its way. `bob hush` also pauses the playback queue, so nothing else
-- starts speaking while the utterance is recorded and routed.
local function hushPlayback()
  hs.task.new(BUN, nil, { BOB, "hush" }):start()
end

-- The other half of that pause: every path that ends without a dispatch has to lift it,
-- or the queue stays muted until the marker's own deadline. Cancel, fat-finger release
-- and dead capture all land here.
local function resumeQueue()
  hs.task.new(BUN, nil, { BOB, "resume" }):start()
end

local function stopUi()
  if alertId then
    hs.alert.closeSpecific(alertId)
    alertId = nil
  end
  if watchdog then
    watchdog:stop()
    watchdog = nil
  end
  if healthTimer then
    healthTimer:stop()
    healthTimer = nil
  end
end

local function dispatch(exitCode, stderrTail)
  local size = hs.fs.attributes(activeWav, "size") or 0
  if size < MIN_AUDIO_BYTES then -- header-only, or too little to be anything but a glitch
    logTake({ outcome = "empty", exit_code = exitCode, stderr = stderrTail })
    notify("recording produced no audio — check Hammerspoon's microphone permission")
    resumeQueue() -- nothing will be routed, so nothing else would lift the pause
    if recordingVisual then os.remove(activeWav) end
    return false
  end
  -- A dispatched take that needed the SIGKILL (exit 9) is one the recorder could not end
  -- on its own; its stderr is the only witness to why, so keep it whenever the exit is not
  -- the ordinary one. The 2026-09-06 stall reached the router with exit 9 and no stderr,
  -- which is most of why it took two sittings to explain.
  logTake({ outcome = "dispatched", exit_code = exitCode, stderr = exitCode ~= NORMAL_EXIT and stderrTail or nil })
  -- Failure notifications belong to the script (mirrors raycast/heybob.sh); success
  -- needs nothing here, because the router's acknowledgement is already speech.
  local args = { DISPATCH, activeWav }
  if recordingVisual then
    if not visualTake or not visualTake.imageCount then
      notify("visual take has no selected image — nothing sent")
      resumeQueue()
      os.remove(activeWav)
      return false
    end
    table.insert(args, tostring(visualTake.imageCount))
  end
  hs.task.new("/bin/bash", nil, args):start()
  return true
end

local function finishVisualIfReady(exitCode, stderrTail)
  if not visualTake or not visualTake.recorderDone or not visualTake.imageCount then return end
  local sent = dispatch(exitCode, stderrTail)
  if not sent then clearOwnImage() end
  visualTake = nil
  recordingVisual = false
end

local function cancelVisual(reason)
  if not visualTake then return end
  clearOwnImage()
  visualTake = nil
  inhibitPttUntilRelease = true
  if selectionTask then
    local task = selectionTask
    selectionTask = nil
    task:terminate()
  end
  if recorder then
    stopRecording(true)
  else
    recordingVisual = false
    os.remove(activeWav)
    resumeQueue()
  end
  hs.alert.show(reason or "Visual take cancelled", 3)
end

local function discardVisualSelection()
  visualTake = nil
  if selectionTask then
    local task = selectionTask
    selectionTask = nil
    task:terminate()
  end
  recordingVisual = false
end

local function onRecorderExit(exitCode, _, stdErr)
  local wasCancelled = cancelled
  local stderrTail = stdErr and stdErr:sub(-800) or ""
  recorder = nil
  if killTimer then
    killTimer:stop()
    killTimer = nil
  end
  stopUi()
  if recordingVisual and not stopRequested and not wasCancelled then
    cancelVisual("Recorder stopped unexpectedly — visual take discarded")
    logTake({ outcome = "recorder-exit", mode = "visual", exit_code = exitCode, stderr = stderrTail })
    os.remove(activeWav)
    recordingVisual = false
    return
  end
  if wasCancelled then
    local wasVisual = recordingVisual
    if wasVisual then clearOwnImage() end
    if recordingVisual then discardVisualSelection() end
    logTake({ outcome = failure or "cancelled", mode = wasVisual and "visual" or "audio", exit_code = exitCode, stderr = failure and stderrTail or nil })
    resumeQueue()
    if wasVisual then os.remove(activeWav) end
    recordingVisual = false
    return
  end
  if hs.timer.secondsSinceEpoch() - startedAt < MIN_SECONDS then
    local wasVisual = recordingVisual
    if wasVisual then clearOwnImage() end
    if recordingVisual then discardVisualSelection() end
    logTake({ outcome = "too-short", mode = wasVisual and "visual" or "audio", exit_code = exitCode })
    resumeQueue()
    if wasVisual then os.remove(activeWav) end
    recordingVisual = false
    return
  end
  if recordingVisual then
    if not visualTake then
      resumeQueue()
      os.remove(activeWav)
      recordingVisual = false
      return
    end
    visualTake.recorderDone = true
    visualTake.exitCode = exitCode
    visualTake.stderrTail = stderrTail
    finishVisualIfReady(exitCode, stderrTail)
    return
  end
  dispatch(exitCode, stderrTail)
end

stopRecording = function(cancel)
  if not recorder then return end
  -- A cancel is never downgraded: the health check cancels while the chord is still held,
  -- and the release that follows within the kill grace must not turn the take back into a
  -- dispatch of whatever fragment reached the disk. A second stop also never re-signals.
  cancelled = cancelled or cancel
  stopRequested = true
  if killTimer then return end
  if healthTimer then -- the take is over; a wav that stops growing after SIGINT is not a stall
    healthTimer:stop()
    healthTimer = nil
  end
  local task = recorder
  task:interrupt() -- SIGINT: the recorder patches the wav header, then onRecorderExit fires
  -- A recorder wedged in CoreAudio can ignore SIGINT — ffmpeg did, because its graceful
  -- handler never ran — which would leave `recorder` set forever, and the
  -- Esc tap swallows every Esc on the machine for as long as it is. Escalate to SIGKILL;
  -- onRecorderExit fires on a killed task too, so the state always unwinds.
  killTimer = hs.timer.doAfter(KILL_GRACE, function()
    killTimer = nil
    if recorder == task and task:isRunning() then
      hs.execute("/bin/kill -9 " .. tostring(task:pid()))
    end
  end)
end

local function startRecording(isVisual)
  hs.fs.mkdir(HOME .. "/bob/state")
  hs.fs.mkdir(HOME .. "/bob/logs")
  hushPlayback() -- PTT is the barge-in: no second shortcut, no waiting on the answer
  recordingVisual = isVisual == true
  activeImageCount = nil
  activeWav = recordingVisual
    and (HOME .. "/bob/state/ptt-visual-" .. tostring(math.floor(hs.timer.secondsSinceEpoch() * 1000)) .. ".wav")
    or WAV
  os.remove(activeWav)
  cancelled = false
  stopRequested = false
  failure = nil
  startedAt = hs.timer.secondsSinceEpoch()
  lastWavBytes = 0
  lastGrowthAt = startedAt
  -- A missing binary would otherwise be indistinguishable from a dead microphone. Name it.
  if not hs.fs.attributes(RECORDER, "mode") then
    logTake({ outcome = "no-recorder", exit_code = -1 })
    notify("recorder binary missing — run hammerspoon/recorder/build.sh")
    resumeQueue()
    recordingVisual = false
    return false
  end
  -- One argument, the destination. The recorder follows the system default input device,
  -- converts whatever native format that device offers to 16 kHz mono 16-bit PCM (Scribe's
  -- preference, and a small upload), and writes each buffer straight to the descriptor —
  -- so file size stays the live health signal it was under ffmpeg's -flush_packets.
  recorder = hs.task.new(RECORDER, onRecorderExit, { activeWav })
  if not recorder:start() then
    recorder = nil
    logTake({ outcome = "no-recorder", exit_code = -1 })
    notify("recorder could not start")
    resumeQueue()
    recordingVisual = false
    os.remove(activeWav)
    return false
  end
  -- Runtime language is the owner's (the clarify_fallback_text precedent).
  alertId = hs.alert.show(recordingVisual and "Recording — select a screen region" or "🎙️ Bob figyel…", MAX_SECONDS)
  watchdog = hs.timer.doAfter(MAX_SECONDS, function()
    if recordingVisual and visualTake and not visualTake.imageCount then
      cancelVisual("Visual take timed out before region selection")
    else
      stopRecording(false) -- treated as a release, not an error
    end
  end)
  -- Capture health, watched for the whole take. Two incidents shaped this:
  --   2026-08-16: AVCaptureSession running, IO started, yet not one frame reached ffmpeg —
  --   discovered only after speaking a whole question into it ("dead-air").
  --   2026-09-06: frames flowed for 4 s of a 39 s hold, then stopped; ffmpeg ignored its
  --   SIGINT, was SIGKILLed, and the 4 s fragment went to the router ("stalled").
  -- The check outlived the recorder that caused both. It stays because a device can still
  -- go away mid-take whoever is recording, and because heybob-rec answers its signal from
  -- a dispatch source rather than the audio thread, so a stall can now end cleanly.
  -- A live mic grows the wav well inside a second — PCM grows on
  -- silence too, so a thinking pause never looks like a stall. A wav that has not grown for
  -- DEAD_AIR_SECONDS means no frames are coming: say so NOW, while the speaker can retry.
  healthTimer = hs.timer.doEvery(HEALTH_POLL_SECONDS, function()
    if recorder == nil or failure then return end
    local size = hs.fs.attributes(activeWav, "size") or 0
    local now = hs.timer.secondsSinceEpoch()
    if size > lastWavBytes then
      lastWavBytes = size
      lastGrowthAt = now
      return
    end
    if now - lastGrowthAt < DEAD_AIR_SECONDS then return end
    if size < MIN_AUDIO_BYTES then
      failure = "dead-air"
      stopRecording(true)
      hs.alert.show("🎙️✗ nincs hang a mikrofonból — engedd el, és próbáld újra", 4)
      notify("dead capture: no audio frames arrived — take logged to ~/bob/logs/ptt.jsonl")
    else
      failure = "stalled"
      local got = audioSeconds(size)
      stopRecording(true)
      hs.alert.show(string.format("🎙️✗ a felvétel elakadt %.0f mp után — engedd el, és próbáld újra", got), 4)
      notify(string.format("stalled capture: audio stopped arriving after %.1f s — take logged to ~/bob/logs/ptt.jsonl", got))
    end
  end)
  return true
end

-- Scripted takes, for reproducing capture failures without a hand on the chord:
--   hs -c "heybobPtt.start()"; sleep 3; hs -c "heybobPtt.stop(true)"
-- A stall is simulated by freezing the recorder mid-take: kill -STOP $(hs -c "print(heybobPtt.pid())").
-- Global on purpose, like the taps below: the `hs` CLI can only reach globals.
heybobPtt = {
  start = function() startRecording(false) end,
  stop = stopRecording,
  pid = function() return recorder and recorder:pid() or nil end,
}

local escCode = hs.keycodes.map.escape

local function chordHeld(flags)
  for name in pairs(PTT_CHORD) do
    if flags[name] ~= true then return false end
  end
  return true
end

local function visualChordHeld(flags)
  if flags.fn then return false end
  for name in pairs(VISUAL_CHORD) do
    if flags[name] ~= true then return false end
  end
  return true
end

local function startVisual()
  if recorder or visualTake then return end
  if not hs.screenRecordingState(true) then
    notify("Grant Hammerspoon Screen Recording permission, then retry the visual take")
    return
  end
  if not startRecording(true) then return end
  inhibitPttUntilRelease = true
  local before = hs.pasteboard.changeCount()
  local take = { imageCount = nil, recorderDone = false, endPressed = false }
  visualTake = take
  local task
  task = hs.task.new("/usr/sbin/screencapture", function(exitCode)
    if selectionTask ~= task or visualTake ~= take then return end
    selectionTask = nil
    local after = hs.pasteboard.changeCount()
    if exitCode ~= 0 or after <= before or hs.pasteboard.readImage() == nil then
      cancelVisual("No image selected — nothing sent")
      return
    end
    take.imageCount = after
    activeImageCount = after
    hs.alert.show("Image ready — keep speaking, then press Globe+Ctrl+Alt", 3)
    if take.recorderDone then
      finishVisualIfReady(take.exitCode, take.stderrTail)
    end
  end, { "-i", "-c", "-x" })
  selectionTask = task
  if not task:start() then
    selectionTask = nil
    cancelVisual("Screen region selector could not start")
  end
end

-- Globals on purpose: an eventtap held only by a local is garbage-collected and
-- silently stops firing — the classic Hammerspoon trap.
--
-- Modifier state arrives as flagsChanged, one event per press or release; the
-- events are never swallowed, because blocking modifier updates would corrupt
-- every other shortcut on the machine.
heybobPttChordTap = hs.eventtap.new({ hs.eventtap.event.types.flagsChanged }, function(ev)
  local held = chordHeld(ev:getFlags())
  if not held then inhibitPttUntilRelease = false end
  if visualTake then
    if held and not visualTake.endPressed then
      visualTake.endPressed = true
      inhibitPttUntilRelease = true
      if not visualTake.imageCount then
        cancelVisual("Select a screen region before ending the visual take")
      else
        stopRecording(false)
      end
    end
    return false
  end
  if held and recorder == nil and not inhibitPttUntilRelease then startRecording(false) end
  if not held and recorder ~= nil and not recordingVisual then stopRecording(false) end
  return false
end)
heybobPttChordTap:start()

heybobPttEscTap = hs.eventtap.new({ hs.eventtap.event.types.keyDown }, function(ev)
  if ev:getKeyCode() == hs.keycodes.map.b and visualChordHeld(ev:getFlags()) then
    if not visualTriggerHeld then
      visualTriggerHeld = true
      startVisual()
    end
    return true
  end
  if ev:getKeyCode() == escCode and visualTake then
    cancelVisual()
    return true
  end
  if ev:getKeyCode() == escCode and recorder ~= nil then
    stopRecording(true)
    return true -- while recording, Esc belongs to the cancel, not the frontmost app
  end
  return false
end)
heybobPttEscTap:start()

heybobPttVisualKeyUpTap = hs.eventtap.new({ hs.eventtap.event.types.keyUp }, function(ev)
  if ev:getKeyCode() == hs.keycodes.map.b and visualTriggerHeld then
    visualTriggerHeld = false
    return true
  end
  return false
end)
heybobPttVisualKeyUpTap:start()
