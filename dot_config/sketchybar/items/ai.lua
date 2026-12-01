-- One merged pill with the remaining quota of each AI provider:
--   Claude and Copilot as % left (helpers/ai_quota.sh can also report
--   OpenRouter and DeepInfra $ credit; add them to `providers` to show them).
-- The number turns yellow at 50% left or less and red under 15% (for credit,
-- under $5 and under $1).
--
-- Data comes from helpers/ai_quota.sh (same sources as the pi usage bar).
-- Providers it doesn't return (no credentials) are hidden. Values it could
-- only get second-hand (this session's last good reading, or failing that
-- pi's cache) are dimmed. Click the pill to refresh.
--
-- A failed fetch is retried after 30 s, then 1, 2, 4 and 8 minutes. Straight
-- after a wake the network often isn't back yet, and without the retry the
-- pill kept showing the last reading from before the sleep (e.g. last month's
-- Copilot usage after it had reset) until the next regular poll.

local colors = require("colors")
local icons = require("icons")
local pill_group = require("pill_group")
local settle = require("settle")

local script = (os.getenv("CONFIG_DIR") or (os.getenv("HOME") .. "/.config/sketchybar")) .. "/helpers/ai_quota.sh"

-- In visual left-to-right order.
local providers = {
	{ key = "claude", icon = icons.ai.claude, color = colors.peach },
	{ key = "copilot", icon = icons.ai.copilot, color = colors.lavender },
	-- { key = "openrouter", icon = icons.ai.openrouter, color = colors.blue },
	-- { key = "deepinfra", icon = icons.ai.deepinfra, color = colors.teal },
}

local keys = {}
for _, provider in ipairs(providers) do
	table.insert(keys, provider.key)
end
local command = script .. " " .. table.concat(keys, " ")

local function level_color(quota)
	local left = quota.remaining
	if quota.kind == "usd" then
		return left < 1 and colors.red or left < 5 and colors.yellow or colors.text
	end
	return left < 15 and colors.red or left <= 50 and colors.yellow or colors.text
end

-- Rounded down, so it never shows more than is actually left.
local function format(quota)
	local left = math.max(0, quota.remaining)
	if quota.kind == "usd" then
		if left >= 10 then
			return string.format("$%d", math.floor(left))
		end
		return string.format("$%.1f", math.floor(left * 10) / 10)
	end
	-- Trim float noise first, the same way the pi usage bar does, so both agree.
	return string.format("%d%%", math.floor(math.floor(left * 1e6 + 0.5) / 1e6))
end

local poll = sbar.add("item", "ai.poll", {
	position = "left",
	drawing = false,
	updates = true,
	update_freq = 900, -- every 15 minutes; click the pill to refresh sooner
})

local spacers = { pill_group.spacer("left") }
local members = {}
local edge_left = pill_group.edge("left")
table.insert(spacers, edge_left)
table.insert(members, edge_left.name)
for i, provider in ipairs(providers) do
	if i > 1 then
		provider.separator = pill_group.separator("left")
		provider.separator:set({ drawing = false })
		table.insert(members, provider.separator.name)
	end
	provider.item = pill_group.member(sbar.add("item", "ai." .. provider.key, {
		position = "left",
		drawing = false,
		icon = { string = provider.icon, color = provider.color },
		label = { string = "…" },
	}))
	table.insert(members, provider.item.name)
end
local edge_right = pill_group.edge("left")
table.insert(spacers, edge_right)
table.insert(members, edge_right.name)
table.insert(spacers, pill_group.spacer("left"))
for _, spacer in ipairs(spacers) do
	spacer:set({ drawing = false })
end
pill_group.bracket(members)

local retry_delays = { 30, 60, 120, 240, 480 }
local retry_count = 0
-- Bumped to cancel a pending retry when a fresh update starts.
local retry_generation = 0

local fetch

local function schedule_retry()
	retry_count = retry_count + 1
	local delay = retry_delays[retry_count]
	if not delay then
		return -- give up until the next poll, wake or click
	end
	retry_generation = retry_generation + 1
	local mine = retry_generation
	sbar.delay(delay, function()
		if mine == retry_generation then
			fetch()
		end
	end)
end

fetch = function()
	sbar.exec(command, function(quotas)
		if type(quotas) ~= "table" then
			schedule_retry()
			return
		end
		local any = false
		local failed = false
		for _, provider in ipairs(providers) do
			local quota = quotas[provider.key]
			if type(quota) ~= "table" then
				quota = nil
			end
			if quota and quota.stale and not quota.expired then
				failed = true
			end
			-- pi's cache can be days old (any pi session rewrites it from
			-- memory), so prefer this session's last good reading.
			if quota and quota.stale and provider.last then
				quota.kind, quota.remaining = provider.last.kind, provider.last.remaining
			elseif quota and not quota.stale then
				provider.last = { kind = quota.kind, remaining = quota.remaining }
			end
			local shown = quota ~= nil and type(quota.remaining) == "number"
			if provider.separator then
				provider.separator:set({ drawing = shown and any })
			end
			if shown then
				provider.item:set({
					drawing = true,
					icon = { color = quota.stale and colors.overlay0 or provider.color },
					label = {
						string = format(quota),
						color = quota.stale and colors.overlay0 or level_color(quota),
					},
				})
			else
				provider.item:set({ drawing = false })
			end
			any = any or shown
		end
		for _, spacer in ipairs(spacers) do
			spacer:set({ drawing = any })
		end
		if failed then
			schedule_retry()
		else
			retry_count = 0
		end
	end)
end

-- A fresh trigger (poll, wake, click) starts the retry sequence over.
local function update()
	retry_count = 0
	retry_generation = retry_generation + 1
	fetch()
end

poll:subscribe({ "routine", "forced" }, update)
-- A network fetch, so it goes last once the wake has settled (see settle.lua).
settle.subscribe("system_woke", update, { delay = 1.5, name = "ai quota" })
for _, provider in ipairs(providers) do
	provider.item:subscribe("mouse.clicked", update)
end
