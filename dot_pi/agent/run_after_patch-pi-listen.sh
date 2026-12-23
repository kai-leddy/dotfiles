#!/usr/bin/env bash
set -euo pipefail

extension_dir="$HOME/.pi/agent/npm/node_modules/@codexstar/pi-listen/extensions"
config_file="$extension_dir/voice/config.ts"
voice_file="$extension_dir/voice.ts"

if [[ ! -f "$config_file" || ! -f "$voice_file" ]]; then
  echo "pi-listen is not installed; skipping its local keybinding patch."
  exit 0
fi

python3 - "$config_file" "$voice_file" <<'PY'
from pathlib import Path
import sys


def replace_once(path: Path, old: str, new: str) -> None:
    text = path.read_text()
    if new in text:
        return
    count = text.count(old)
    if count != 1:
        raise SystemExit(f"Expected exactly one patch point in {path}, found {count}")
    path.write_text(text.replace(old, new, 1))


config_path, voice_path = map(Path, sys.argv[1:])
replace_once(
    config_path,
    '\t/** Global-only shortcut used to toggle recording without hold-to-talk */\n\ttoggleShortcut?: string;\n',
    '\t/** Global-only shortcut used to toggle recording without hold-to-talk */\n\ttoggleShortcut?: string;\n\t/** Disable SPACE hold-to-talk while keeping the toggle shortcut available. */\n\tholdToTalkEnabled?: boolean;\n',
)
replace_once(
    config_path,
    '\ttoggleShortcut: "ctrl+shift+v",\n\t// TTS defaults',
    '\ttoggleShortcut: "ctrl+shift+v",\n\tholdToTalkEnabled: true,\n\t// TTS defaults',
)
replace_once(
    config_path,
    '\t\ttoggleShortcut: source !== "project" && typeof rawVoice.toggleShortcut === "string"\n\t\t\t? rawVoice.toggleShortcut\n\t\t\t: DEFAULT_CONFIG.toggleShortcut,\n\t\t// TTS fields',
    '\t\ttoggleShortcut: source !== "project" && typeof rawVoice.toggleShortcut === "string"\n\t\t\t? rawVoice.toggleShortcut\n\t\t\t: DEFAULT_CONFIG.toggleShortcut,\n\t\tholdToTalkEnabled: typeof rawVoice.holdToTalkEnabled === "boolean"\n\t\t\t? rawVoice.holdToTalkEnabled\n\t\t\t: DEFAULT_CONFIG.holdToTalkEnabled,\n\t\t// TTS fields',
)
replace_once(
    voice_path,
    '\t\t\t// ── SPACE handling ──\n\t\t\tif (matchesKey(data, "space")) {',
    '\t\t\t// ── SPACE hold-to-talk (optional) ──\n\t\t\tif (matchesKey(data, "space") && config.holdToTalkEnabled !== false) {',
)
PY
