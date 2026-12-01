--- Empties the bar before the Mac sleeps and rebuilds it once the wake settles.
--- @module sleep_guard
---
--- Sketchybar gives every item its own window on every display, so this config
--- owns about 200 windows (68 items x 3 displays). On every display added,
--- removed, moved or resized event, and twice on system_woke, sketchybar
--- destroys all of them and opens them again (bar_manager_reset in its
--- source). A wake with the DisplayLink monitors fires dozens of those events in
--- the first 20 seconds, so that's thousands of window opens while WindowServer
--- is busy bringing the displays back. The log after a wake was full of
--- "transaction timed out" from WindowServer and "invalid context" from
--- sketchybar. DisplayLink's screen capture also lists every window on screen
--- about once a second, so it pays for each of those windows too.
---
--- So on system_will_sleep this removes every item except its own hidden one,
--- and the resets during the wake only have a handful of windows to rebuild.
--- When no display_change, system_woke or screen_unlocked has arrived for
--- settings.sleep_guard.wait seconds (at most max_wait in total), it restarts
--- the sketchybar process and the bar comes back, built once. The bar is empty
--- for those few seconds after a wake.
---
--- It restarts the process rather than running `sketchybar --reload`, because a
--- reload keeps the old process and its view of the displays. The DisplayLink
--- monitors can come back from a wake with new display IDs (10 and 11 became 14
--- and 15 on 1 Dec 2026). The running sketchybar kept the old IDs, so after a
--- reload its bars on the external monitors never drew. A new process reads
--- the current IDs, and WindowServer frees every window the old one leaked.
---
--- If the sleep is cancelled after system_will_sleep, no wake event comes; the
--- routine check below reloads the bar a minute or so later.

local debounce = require("debounce")
local settings = require("settings")
local settle = require("settle") -- registers screen_unlocked

local cfg = settings.sleep_guard
local name = "sleep_guard"

local guard = sbar.add("item", name, { drawing = false, updates = true, update_freq = 30 })

-- os.time() of the strip, nil while the bar is built.
local stripped_at = nil
-- Display events also arrive as the displays switch off before the sleep. A
-- timer started then would fire the moment the Mac wakes, in the middle of the
-- burst, so only count events once a wake has been seen.
local woke = false

local reload = debounce.trailing(cfg.wait, function()
	if not stripped_at then
		return
	end
	settle.log("sleep guard: restarting sketchybar")
	stripped_at, woke = nil, false
	-- launchd (brew services) starts it again. If sketchybar isn't running as
	-- that job, fall back to a reload.
	sbar.exec("/bin/launchctl kickstart -k gui/$(id -u)/" .. cfg.launchd_label
		.. " || /opt/homebrew/bin/sketchybar --reload")
end, { max_wait = cfg.max_wait })

local function strip()
	if stripped_at then
		return
	end
	local bar = sbar.query("bar")
	if type(bar) ~= "table" or type(bar.items) ~= "table" then
		return
	end
	stripped_at, woke = os.time(), false
	settle.log("sleep guard: removing " .. (#bar.items - 1) .. " items")
	-- One message instead of one per item.
	sbar.begin_config()
	for _, item in ipairs(bar.items) do
		if item ~= name then
			sbar.remove(item)
		end
	end
	sbar.end_config()
end

guard:subscribe("system_will_sleep", strip)

guard:subscribe({ "system_woke", "screen_unlocked" }, function()
	if stripped_at then
		woke = true
		reload()
	end
end)

guard:subscribe("display_change", function()
	if stripped_at and woke then
		reload() -- pushes the reload back until the burst is over
	end
end)

guard:subscribe("routine", function()
	if stripped_at and os.time() - stripped_at > 60 then
		woke = true
		reload()
	end
end)
