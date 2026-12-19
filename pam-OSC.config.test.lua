-- PAM-16: off-console test of the pamConfig parser in pam-OSC.lua.
-- Run from the repo root:  lua pam-OSC.config.test.lua
-- Loads the plugin with the test hook set (no MA3 API is touched at load) and
-- exercises the pure parser. Exits non-zero on any failure.

_G.__PAM_OSC_TEST = true
local chunk = assert(loadfile("pam-OSC.lua"))
chunk() -- runs the file top-to-bottom; sets the test hook, returns main (ignored)
local parse = assert(_G.__PAM_OSC_TEST.parsePamConfig, "test hook not exposed")

local failures = 0
local function check(name, cond)
  if cond then
    print("ok   - " .. name)
  else
    failures = failures + 1
    print("FAIL - " .. name)
  end
end
local function eqlist(a, b)
  if #a ~= #b then return false end
  for i = 1, #a do if a[i] ~= b[i] then return false end end
  return true
end

-- Absent / empty → nil so the plugin keeps its built-in defaults (AC-5/AC-6).
check("nil for empty string", parse("") == nil)
check("nil for nil", parse(nil) == nil)

-- Full config string (the app's serialize format).
local c = parse("v=1;e=101,102,201,341;c=1;n=1;r=0;t=0;p=0")
check("version parsed", c.version == 1)
check("executors parsed in order", eqlist(c.executors, { 101, 102, 201, 341 }))
check("sendColors true", c.sendColors == true)
check("sendNames true", c.sendNames == true)
check("resendButtons false", c.resendButtons == false)
check("sendTimecode false", c.sendTimecode == false)
check("fixedPage 0", c.fixedPage == 0)

-- Flag + fixedPage variations, and an empty executor list.
local c2 = parse("v=1;e=;c=0;n=0;r=1;t=1;p=7")
check("empty executor list", #c2.executors == 0)
check("sendColors false", c2.sendColors == false)
check("resendButtons true", c2.resendButtons == true)
check("sendTimecode true", c2.sendTimecode == true)
check("fixedPage 7", c2.fixedPage == 7)

-- Regression for the watch-set gap the OSC probe found: the high APC40 grid
-- executors (up to 348) must survive parsing, not be clamped to an old range.
local c3 = parse("v=1;e=301,311,321,331,341,348;c=1;n=1;r=0;t=0;p=0")
check("high grid execs kept (>322)", eqlist(c3.executors, { 301, 311, 321, 331, 341, 348 }))

-- PAM-13: the pure OSC self-check planner (AC-3..AC-5, EC-1, EC-2).
local plan = assert(_G.__PAM_OSC_TEST.planOscCheck, "planOscCheck not exposed")
local flag = _G.__PAM_OSC_TEST.oscFlag
local function has(list, needle)
  for _, v in ipairs(list) do if string.find(v, needle, 1, true) then return true end end
  return false
end
local receiveOk = { name = "pam-osc-receive", port = 9003, destinationIp = "127.0.0.1", receive = true, receiveCommand = true }
local feedbackOk = { name = "pam-osc", port = 9004, destinationIp = "192.168.1.20", receive = false, receiveCommand = false }

check("oscFlag reads Yes/No/booleans", flag("Yes") and flag(true) and flag("1") and not flag("No") and not flag(nil))

local p0 = plan({}, true)
check("empty config -> create both", eqlist(p0.create, { "receive", "feedback" }) and #p0.warnings == 0)

-- Review BUG-3: another app's command line on its own port must not win over ours.
local companion = { name = "Companion", port = 8000, receive = true, receiveCommand = true }
local customReceive = { name = "my-ma3-in", port = 9003, receive = true, receiveCommand = true }
local pPick = plan({ companion, customReceive, feedbackOk }, true)
check("prefers the command line on the default port", has(pPick.ok, 'receive entry "my-ma3-in"') and not has(pPick.ok, "Companion"))

local p1 = plan({ receiveOk, feedbackOk }, false)
check("working config -> nothing to create, no warnings", #p1.create == 0 and #p1.warnings == 0 and #p1.ok == 2)

local p2 = plan({ { name = "my-input", port = 8000, receive = true, receiveCommand = true }, feedbackOk }, false)
check("hand-made receive entry with another name is accepted", #p2.create == 0)
check("...but its non-default port is reported (EC-2)", has(p2.warnings, "port 8000"))

local p3 = plan({ { name = "pam-osc-receive", port = 9003, receive = true, receiveCommand = false }, feedbackOk }, false)
check("receive entry without Receive Command -> warning, no duplicate (EC-1)", #p3.create == 0 and has(p3.warnings, "Receive Command"))

local p4 = plan({ receiveOk, { name = "pam-osc", port = 9100, destinationIp = "10.0.0.5" } }, false)
check("feedback entry on wrong port -> warning, no duplicate (EC-1)", #p4.create == 0 and has(p4.warnings, "port 9100"))

local p5 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1" } }, false)
check("console sending to 127.0.0.1 -> destination warning", has(p5.warnings, "Destination IP"))
local p6 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1" } }, true)
check("onPC sending to 127.0.0.1 -> fine", #p6.warnings == 0)

local p7 = plan({ { name = "pam-osc", port = 9004, destinationIp = "10.0.0.5", receive = true, receiveCommand = true } }, false)
check("the feedback entry never doubles as the receive entry", eqlist(p7.create, { "receive" }))

-- Review BUG-4: the feedback entry's Send Command + mode are checked — but only
-- when they could actually be read (nil = unknown, no warning).
local p8 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1", sendCommand = false } }, true)
check("feedback entry with Send Command off -> warning, no ok line", has(p8.warnings, "Send Command") and #p8.ok == 1)
local p9 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1", sendCommand = true, mode = "TCP" } }, true)
check("feedback entry on TCP -> warning", has(p9.warnings, "UDP"))
local p10 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1", sendCommand = true, mode = "UDP" } }, true)
check("feedback entry on UDP with Send Command -> fine", #p10.warnings == 0 and #p10.ok == 2)

-- Review BUG-2: Name first, every toggle off before any is switched on, and
-- the final values match the shipped OSC config export.
local template = assert(_G.__PAM_OSC_TEST.oscEntryTemplate, "oscEntryTemplate not exposed")
local function finalValues(steps)
  local final = {}
  for _, s in ipairs(steps) do final[s[1]] = s[2] end
  return final
end
local function firstYesAfterAllNo(steps)
  local lastNo, firstYes = 0, math.huge
  for i, s in ipairs(steps) do
    if s[2] == "No" then lastNo = i end
    if s[2] == "Yes" and i < firstYes then firstYes = i end
  end
  return lastNo < firstYes
end
for _, kind in ipairs({ "receive", "feedback" }) do
  local steps = template(kind, "127.0.0.1")
  check(kind .. " template sets Name first", steps[1][1] == "Name")
  check(kind .. " template switches toggles off before any on", firstYesAfterAllNo(steps))
end
local rf = finalValues(template("receive", "127.0.0.1"))
check("receive entry final values", rf.Name == "pam-osc-receive" and rf.Port == "9003" and rf.Mode == "UDP"
  and rf.Receive == "Yes" and rf.ReceiveCommand == "Yes" and rf.Send == "No" and rf.SendCommand == "No"
  and rf.EchoInput == "No" and rf.EchoOutput == "No")
local ff = finalValues(template("feedback", "10.0.0.9"))
check("feedback entry final values", ff.Name == "pam-osc" and ff.Port == "9004" and ff.DestinationIP == "10.0.0.9"
  and ff.SendCommand == "Yes" and ff.Send == "No" and ff.Receive == "No" and ff.ReceiveCommand == "No")

-- PAM-18 AC-5: the uninstall only ever touches pam-osc_ QuickKeys.
local isPam = assert(_G.__PAM_OSC_TEST.isPamQuickkeyName, "isPamQuickkeyName not exposed")
check("pam-osc_GO is ours", isPam("pam-osc_GO"))
check("user QuickKeys are not ours", not isPam("GO") and not isPam("My pam-osc_GO") and not isPam("pam-oscGO"))
check("a name with a quote is never ours (Cmd embedding)", not isPam('pam-osc_A" ; Delete Show'))
check("non-strings are not ours", not isPam(nil) and not isPam(12))

-- Review BUG-4 follow-ups: an enum/number mode is not a TCP warning; Receive
-- Command on the send entry is flagged.
local p11 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1", sendCommand = true, mode = "0" } }, true)
check("numeric mode is not mistaken for TCP", #p11.warnings == 0)
local p12 = plan({ receiveOk, { name = "pam-osc", port = 9004, destinationIp = "127.0.0.1", receiveCommand = true } }, true)
check("Receive Command on the send entry is flagged", has(p12.warnings, "Receive Command"))

local same = assert(_G.__PAM_OSC_TEST.sameExceptRemoved, "sameExceptRemoved not exposed")
check("sameExceptRemoved: exact removal", same({ "a", "b", "c" }, { "a", "c" }, 2))
check("sameExceptRemoved: wrong one gone", not same({ "a", "b", "c" }, { "b", "c" }, 2))
check("sameExceptRemoved: nothing gone", not same({ "a", "b" }, { "a", "b" }, 1))

-- Review N1: deleteChild against a fake OSCBase. HandleToInt / Ptr / Delete
-- are the MA3 API surface it relies on.
local del = assert(_G.__PAM_OSC_TEST.deleteChild, "deleteChild not exposed")
_G.HandleToInt = function(h) return h.id end
_G.ErrPrintf = function() end
_G.Printf = function() end
local function fakeBase(names, opts)
  opts = opts or {}
  local base = { kids = {} }
  for i, n in ipairs(names) do base.kids[i] = { id = 100 + i, Name = n, Get = function(self, k) return self[k] end } end
  function base:Children() local c = {} for i, k in ipairs(self.kids) do c[i] = k end return c end
  function base:Ptr(i) return self.kids[i + (opts.ptrOffset or 0)] end
  function base:Delete(i) table.remove(self.kids, i + (opts.deleteOffset or 0)) end
  return base
end
local function namesOf(b) local n = {} for i, k in ipairs(b.kids) do n[i] = k.Name end return table.concat(n, ",") end

local b1 = fakeBase({ "Companion", "pam-osc-receive", "pam-osc", "TouchOSC" })
check("deleteChild removes exactly the target", del(b1, b1.kids[3]) and namesOf(b1) == "Companion,pam-osc-receive,TouchOSC")
local b2 = fakeBase({ "Companion", "pam-osc", "TouchOSC" }, { ptrOffset = -1 })
check("deleteChild refuses when the index does not point at the target", not del(b2, b2.kids[2]) and namesOf(b2) == "Companion,pam-osc,TouchOSC")
local b3 = fakeBase({ "Companion", "pam-osc", "TouchOSC" }, { deleteOffset = -1 })
check("deleteChild reports a wrong delete as failure", not del(b3, b3.kids[2]))
local b4 = fakeBase({ "pam-osc" })
check("...and refuses every later delete in this run", not del(b4, b4.kids[1]) and namesOf(b4) == "pam-osc")

if failures == 0 then
  print("\nALL PASS")
  os.exit(0)
else
  print("\n" .. failures .. " FAILURE(S)")
  os.exit(1)
end
