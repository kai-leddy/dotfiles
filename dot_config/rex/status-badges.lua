-- Status badges for Rex tabs.
--
-- Puts an emoji in front of a tab's name while a program in it reports a
-- status that needs you (OSC 7501, which Pi and other agents send):
--
--   🔴 blocked   waiting for an answer, approval or login
--   ❌ error     stopped with an error
--   ✅ done      finished, and you haven't opened the tab since
--
-- Working and idle tabs keep their plain names. A ✅ or ❌ goes away when you
-- switch to the tab; a 🔴 stays until the program moves on.
--
-- Rex only runs event handlers in scripts, not in init.lua, so this runs as
-- `rex do ~/.config/rex/status-badges.lua --all`, kept alive by the launchd
-- agent ~/Library/LaunchAgents/com.kaileddy.rex-status-badges.plist.
-- Starting it again cleans up badges left behind by an earlier run.

local BADGES = { blocked = "🔴 ", error = "❌ ", done = "✅ " }
local RANK = { blocked = 3, error = 2, done = 1 }
-- Tabs Rex hasn't been given a name show the terminal title instead.
local GENERATED_WINDOW = "^Window %x+$"
local TERMINAL = "com.superlogical.terminal"

local block_state = {} -- block_id -> "blocked" | "error" | "done"
local seen = {} -- window_id -> true once opened while showing ✅ or ❌
local from_title = {} -- window_id -> true when the badge went on a title, not a label

local function log(...)
	print(os.date("%H:%M:%S"), ...)
end

local function strip(label)
	for _, badge in pairs(BADGES) do
		if label:sub(1, #badge) == badge then
			return label:sub(#badge + 1)
		end
	end
	return label
end

-- A script only reaches the sessions it has attached to, even with --all.
local function attach(session_id)
	local ok, err = rex.call("session.attach", { session_id = session_id })
	if ok == nil then
		log("attach failed", session_id, tostring(err))
	end
	return ok ~= nil
end

local function call(method, args, quiet)
	local result, err = rex.call(method, args)
	if result == nil and args.session_id and tostring(err):find("not attached", 1, true) and attach(args.session_id) then
		result, err = rex.call(method, args)
	end
	if result == nil and not quiet then
		log("call failed", method, tostring(err))
	end
	return result
end

-- The most urgent status any program in the block reports, or nil.
local function read_state(session_id, block_id)
	local result = call("block.method", { session_id = session_id, block_id = block_id, method = "program_status" }, true)
	local best
	for _, record in ipairs(result and result.records or {}) do
		local rank = RANK[record.state]
		if rank and (best == nil or rank > RANK[best]) then
			best = record.state
		end
	end
	return best
end

local function window_blocks(window)
	local blocks = {}
	for _, layer in ipairs(window.layers or {}) do
		for _, block in ipairs(layer.blocks or {}) do
			blocks[#blocks + 1] = block
		end
	end
	return blocks
end

-- Brings every tab in the session in line with its blocks' statuses.
local function refresh(session_id)
	local view = call("session.view", { session_id = session_id })
	if view == nil then
		return
	end
	for _, window in ipairs(view.windows or {}) do
		local wid = window.window_id
		local state, state_block
		for _, block in ipairs(window_blocks(window)) do
			local s = block_state[block.block_id]
			if s and (state == nil or RANK[s] > RANK[state]) then
				state, state_block = s, block.block_id
			end
		end
		if state ~= "blocked" and seen[wid] then
			state = nil
		end

		local current = window.label or ""
		local base = strip(current)
		local wanted
		if state then
			if base == "" or base:match(GENERATED_WINDOW) then
				local t = call("block.method", { session_id = session_id, block_id = state_block, method = "title" }, true)
				base = (t and t.title ~= "" and t.title) or base
				from_title[wid] = true
			end
			wanted = BADGES[state] .. base
		elseif from_title[wid] then
			wanted = ""
		else
			wanted = base
		end
		if not state then
			from_title[wid] = nil
		end

		if wanted ~= current and not (wanted == "" and current:match(GENERATED_WINDOW)) then
			call("session.set_window_label", { session_id = session_id, window_id = wid, label = wanted })
		end
	end
end

local function window_of(session_id, block_id)
	local view = call("session.view", { session_id = session_id })
	for _, window in ipairs(view and view.windows or {}) do
		for _, block in ipairs(window_blocks(window)) do
			if block.block_id == block_id then
				return window.window_id
			end
		end
	end
end

local function on_status(ctx)
	local sid, bid = ctx.session_id, ctx.block_id
	if not sid or not bid then
		return
	end
	local state = read_state(sid, bid)
	if state ~= block_state[bid] then
		block_state[bid] = state
		local wid = window_of(sid, bid)
		if wid then
			seen[wid] = nil
		end
	end
	refresh(sid)
end

rex.on("terminal.program_status_changed", on_status)
rex.on("terminal.program_status_removed", on_status)

rex.on("active_window_changed", function(ctx, ev)
	if ev.window_id then
		seen[ev.window_id] = true
	end
	if ctx.session_id then
		refresh(ctx.session_id)
	end
end)

-- Someone renamed a tab (for example Pi naming it after the task): put the
-- badge back on the new name. Rex sends this for our own renames too, which
-- refresh then leaves alone.
rex.on("window_label_changed", function(ctx)
	if ctx.session_id then
		refresh(ctx.session_id)
	end
end)

rex.on("block_closed", function(ctx, ev)
	if ev.block_id then
		block_state[ev.block_id] = nil
	end
	if ctx.session_id then
		refresh(ctx.session_id)
	end
end)

rex.on("window_closed", function(_, ev)
	if ev.window_id then
		seen[ev.window_id] = nil
		from_title[ev.window_id] = nil
	end
end)

rex.on("session_created", function(_, ev)
	if ev.session and ev.session.session_id then
		attach(ev.session.session_id)
	end
end)

-- A tab moved in from another session arrives as a new window.
rex.on("window_created", function(ctx)
	if ctx.session_id then
		refresh(ctx.session_id)
	end
end)

-- Pick up what is already showing, and clear badges from an earlier run.
local sessions = call("session.list", {})
for _, session in ipairs(sessions and sessions.sessions or {}) do
	local sid = session.session_id
	attach(sid)
	local view = call("session.view", { session_id = sid })
	for _, window in ipairs(view and view.windows or {}) do
		for _, block in ipairs(window_blocks(window)) do
			if block.creator_name == TERMINAL then
				block_state[block.block_id] = read_state(sid, block.block_id)
			end
		end
		-- Treat the tab each session shows as already seen.
		if window.window_id == view.active_window_id then
			seen[window.window_id] = true
		end
	end
	refresh(sid)
end
log("status badges running")
