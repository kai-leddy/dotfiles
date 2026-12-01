-- One gap size for everything around the pills: screen top to pill, screen
-- side to pill, pill to pill, and pill to the window below. If you change it,
-- update the gaps in ~/.config/aerospace/aerospace.toml (the comment there has
-- the formulas) and run `aerospace reload-config`.
local gap = 8
-- Pill height.
local item_height = 26

return {
	font = {
		family = "FantasqueSansM Nerd Font",
		style = "Bold",
		size = 16.0,
	},
	padding = { small = 4, big = 8, bigger = 12, biggest = 16 },
	-- See settle.lua. Refreshes triggered by wake / unlock / display changes
	-- wait until no such event has arrived for `wait` seconds (at most
	-- `max_wait` in total), then run once. `debug` logs every raw event and
	-- every flush to /tmp/sketchybar-settle.log; turn it off when you're done.
	settle = { wait = 2, max_wait = 10, debug = false },
	-- See sleep_guard.lua. The bar is emptied before a sleep and reloaded once
	-- no wake or display event has arrived for `wait` seconds (at most
	-- `max_wait` after the first one). A wake with the DisplayLink monitors
	-- sends display events for about 20 seconds. The bar comes back by
	-- restarting this launchd job (the one `brew services` created).
	sleep_guard = { wait = 3, max_wait = 30, launchd_label = "sh.brew.sketchybar" },
	bar = {
		gap = gap,
		item_height = item_height,
		-- Pills are vertically centred, so this leaves `gap` above and below.
		height = item_height + 2 * gap,
		-- Every item gets half the gap as padding on each side, so neighbouring
		-- pills end up `gap` apart. The bar adds the other half at the screen
		-- edges.
		item_padding = gap / 2,
		-- Extra space at the left and right screen edges, on top of the usual
		-- gap. macOS draws its privacy dot (e.g. DisplayLink's screen capture) in
		-- the top-right corner; this keeps it off the clock. Applied to both
		-- sides so the bar stays symmetrical. If you change it, update
		-- gaps.outer.left/right/bottom in ~/.config/aerospace/aerospace.toml too.
		edge_inset = 14,
		-- Line graphs inside the pills (graph.lua): plot width in points, and
		-- the height of the track behind it (0% at its bottom, 100% at its top).
		graph_width = 30,
		graph_height = 14,
	},
}
