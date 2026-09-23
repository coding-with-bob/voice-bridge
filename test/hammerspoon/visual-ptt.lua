-- Synthetic Hammerspoon harness: no microphone, screen capture, or clipboard access.
local taps, tasks, timers = {}, {}, {}
local imageCount, imageReady = 10, false
local wavSize = 32000
local now = 100
local originalRemove = os.remove
local originalOpen = io.open
local pending = {}
local logged = {}
os.remove = function() return true end
io.open = function(path, mode)
  if path:match("/bob/logs/ptt%.jsonl$") then
    return { write = function() end, close = function() end }
  end
  return originalOpen(path, mode)
end
local function flush()
  while #pending > 0 do table.remove(pending, 1)() end
end

hs = {
  fs = { mkdir = function() end, attributes = function(path, field)
    if field == "mode" then return "file" end
    if field == "size" then return wavSize end
  end },
  timer = {
    secondsSinceEpoch = function() return now end,
    doAfter = function(_, fn)
      local timer = { delay = _, run = fn, stop = function() end }
      table.insert(timers, timer)
      return timer
    end,
    doEvery = function(_, fn) return { run = fn, stop = function() end } end,
  },
  task = { new = function(path, callback, args)
    local task = { path = path, callback = callback, args = args, running = false }
    function task:start() self.running = true; table.insert(tasks, self); return self end
    function task:interrupt()
      self.running = false
      table.insert(pending, function() self.callback(0, "", "") end)
    end
    function task:terminate() self.running = false; if self.callback then self.callback(1, "", "") end end
    function task:isRunning() return self.running end
    function task:pid() return 123 end
    return task
  end },
  notify = { new = function() return { send = function() end } end },
  alert = { show = function() return 1 end, closeSpecific = function() end },
  json = { encode = function(fields) table.insert(logged, fields); return "{}" end },
  execute = function() end,
  pasteboard = {
    changeCount = function() return imageCount end,
    readImage = function() return imageReady and {} or nil end,
    clearContents = function() imageReady = false; imageCount = imageCount + 1 end,
  },
  screenRecordingState = function() return true end,
  keycodes = { map = { escape = 53, b = 11 } },
  eventtap = { event = { types = { flagsChanged = 1, keyDown = 2, keyUp = 3 } }, new = function(kinds, callback)
    taps[kinds[1]] = callback
    return { start = function() end }
  end },
}

local function event(key, flags)
  return { getKeyCode = function() return key end, getFlags = function() return flags end }
end
local function count(path)
  local n = 0
  for _, task in ipairs(tasks) do if task.path == path then n = n + 1 end end
  return n
end
local function latest(path)
  for i = #tasks, 1, -1 do if tasks[i].path == path then return tasks[i] end end
end
local function latestTimer(delay)
  for i = #timers, 1, -1 do if timers[i].delay == delay then return timers[i] end end
end
local hyper = { ctrl = true, alt = true, cmd = true, shift = true }
local ptt = { fn = true, ctrl = true, alt = true }
local release = {}
local function beginVisual()
  assert(taps[2](event(11, hyper)) == true)
  taps[3](event(11, release))
end

dofile("hammerspoon/heybob-ptt.lua")

-- A visual take survives modifier release, freezes the selection, and ends on the
-- NEXT PTT press. A held/repeated end chord must not start an ordinary audio take.
assert(taps[2](event(11, hyper)) == true)
assert(count("/usr/sbin/screencapture") == 1)
assert(count(os.getenv("HOME") .. "/dev/hey-bob/hammerspoon/recorder/heybob-rec") == 1)
taps[1](event(nil, release))
assert(count("/bin/bash") == 0)
imageCount, imageReady = 11, true
latest("/usr/sbin/screencapture").callback(0, "", "")
now = 101
taps[1](event(nil, ptt))
flush()
assert(count("/bin/bash") == 1)
assert(latest("/bin/bash").args[3] == "11")
assert(logged[#logged].mode == "visual" and logged[#logged].image_change_count == 11)
taps[1](event(nil, ptt))
assert(count("/bin/bash") == 1)
taps[1](event(nil, release))
taps[3](event(11, release))

-- Selection canceled with Esc: no dispatch and the quiet queue is resumed.
imageReady = false
assert(taps[2](event(11, hyper)) == true)
local beforeDispatch = count("/bin/bash")
local beforeResume = 0
for _, task in ipairs(tasks) do if task.args and task.args[2] == "resume" then beforeResume = beforeResume + 1 end end
assert(taps[2](event(53, release)) == true)
flush()
assert(count("/bin/bash") == beforeDispatch)
local afterResume = 0
for _, task in ipairs(tasks) do if task.args and task.args[2] == "resume" then afterResume = afterResume + 1 end end
assert(afterResume > beforeResume)
taps[3](event(11, release))

-- Ending before region selection cancels the whole visual take.
assert(taps[2](event(11, hyper)) == true)
beforeDispatch = count("/bin/bash")
taps[1](event(nil, ptt))
flush()
assert(count("/bin/bash") == beforeDispatch)
taps[1](event(nil, release))
taps[3](event(11, release))

-- The original held chord still records on press and dispatches on release.
local recorderPath = os.getenv("HOME") .. "/dev/hey-bob/hammerspoon/recorder/heybob-rec"
local audioBefore = count("/bin/bash")
taps[1](event(nil, ptt))
assert(count(recorderPath) >= 4)
now = now + 1
taps[1](event(nil, release))
flush()
assert(count("/bin/bash") == audioBefore + 1)
assert(latest("/bin/bash").args[3] == nil)
assert(logged[#logged].mode == "audio")

-- A canceled selector's late callback cannot attach its image to a new take.
imageReady = false
beginVisual()
local oldSelector = latest("/usr/sbin/screencapture")
taps[2](event(53, release))
flush()
beginVisual()
local newSelector = latest("/usr/sbin/screencapture")
assert(oldSelector ~= newSelector)
imageCount, imageReady = imageCount + 1, true
oldSelector.callback(0, "", "")
local queuedBefore = count("/bin/bash")
now = now + 1
taps[1](event(nil, ptt)) -- no image accepted from the canceled selector
flush()
assert(count("/bin/bash") == queuedBefore)
taps[1](event(nil, release))

-- A cancel clears only this take's image, preserving a newer user copy.
beginVisual()
imageCount, imageReady = imageCount + 1, true
latest("/usr/sbin/screencapture").callback(0, "", "")
local capturedCount = imageCount
taps[2](event(53, release))
flush()
assert(not imageReady and imageCount == capturedCount + 1)
beginVisual()
imageCount, imageReady = imageCount + 1, true
latest("/usr/sbin/screencapture").callback(0, "", "")
imageCount = imageCount + 1 -- a separate user copy replaces the selected image
capturedCount = imageCount
taps[2](event(53, release))
flush()
assert(imageReady and imageCount == capturedCount)

-- The visual watchdog before selection and unexpected recorder exit fail closed.
imageReady = false
beginVisual()
queuedBefore = count("/bin/bash")
latestTimer(120).run()
flush()
assert(count("/bin/bash") == queuedBefore)
beginVisual()
imageCount, imageReady = imageCount + 1, true
latest("/usr/sbin/screencapture").callback(0, "", "")
latest(recorderPath).callback(1, "", "recorder failed")
assert(count("/bin/bash") == queuedBefore)
assert(not imageReady)

os.remove = originalRemove
io.open = originalOpen
print("visual PTT lifecycle passed")
