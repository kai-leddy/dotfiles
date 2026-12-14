#!/usr/bin/env bash
# Re-applies the Rex app settings that init.lua can't hold yet (rex.set only
# covers resume rules for now). Run it from a Rex terminal with Remote Control
# on (Settings > General). Every command is idempotent.
set -euo pipefail

rex_do() { rex do "$@" >/dev/null; }
S=client.setting

# The Nerd Font "Mono" variant squeezes icons into one cell, so they render
# tiny. The plain variant matches Ghostty and keeps them full size.
rex_do $S.terminal.typography.font value="FantasqueSansM Nerd Font"

# Make agent status (working / blocked / done / error) obvious.
rex_do $S.notifications.activity.tab_activity value=true
rex_do $S.notifications.activity.system_notifications value=true
rex_do $S.notifications.activity.dock_badge value=true
rex_do $S.notifications.activity.sounds value=true
rex_do $S.notifications.activity.status_working --args '{"tabs":true,"notifications":false,"sound":false,"dock_badge":false}'
rex_do $S.notifications.activity.status_blocked --args '{"tabs":true,"notifications":true,"sound":true,"sound_name":"attention","dock_badge":true}'
rex_do $S.notifications.activity.status_error --args '{"tabs":true,"notifications":true,"sound":true,"sound_name":"error","dock_badge":true}'
rex_do $S.notifications.activity.status_done --args '{"tabs":true,"notifications":true,"sound":true,"sound_name":"success","dock_badge":true}'
rex_do $S.interface.tabs.color value=always
rex_do $S.interface.panes.headers value=always_show
# Show the titles programs set (Pi names its tab after the task).
rex_do $S.terminal.titles.prefer_generated value=false

# Themes: importing adds a new copy each time, so this only runs with --themes.
if [[ "${1:-}" == "--themes" ]]; then
	rex_do client.theme.import path="/Applications/Ghostty.app/Contents/Resources/ghostty/themes/Catppuccin Latte"
	rex_do client.theme.import path="$HOME/.config/rex/themes/Catppuccin Mocha Black"
fi

echo "Rex settings applied."
