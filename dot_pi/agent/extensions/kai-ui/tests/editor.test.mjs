import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { frameEditor } from "../editor.ts";
import { VoiceIndicator } from "../voice.ts";

const esc = "\x1b[";
const border = (s) => `${esc}34m${s}${esc}39m`;
const inverse = (s) => `${esc}7m${s}${esc}27m`;
const color = (s) => `${esc}35m${s}${esc}39m`;

// A border like pi-vim's top-left output, with the reset just after the label.
function makeEditor({ mode = "INSERT", position = "top", vim = true, completion = false, hint = "", hostLabel = false } = {}) {
	const editor = {
		borderColor: border,
		renderBottomBorder(width) { return border("─".repeat(width)); },
		isShowingAutocomplete() { return completion; },
		handleMouse(event) { return event; },
		render(width) {
			const label = hostLabel ? inverse(border(` ${mode} `)) : color(inverse(` ${mode} `));
			const remaining = Math.max(0, width - visibleWidth(label) - visibleWidth(hint));
			const top = position === "top"
				? `${esc}0m${label}${esc}0m${border("─".repeat(remaining) + hint)}`
				: border("─".repeat(Math.max(0, width - visibleWidth(hint))) + hint);
			const bottom = this.renderBottomBorder(width, 0);
			const last = position === "bottom" ? border("─".repeat(remaining)) + label : bottom;
			return [top, inverse("selection") + " ".repeat(Math.max(0, width - 9)), last, ...(completion ? ["completion"] : [])];
		},
	};
	if (vim) editor.getMode = () => "insert";
	return editor;
}

// Check the actual SGR state at a substring, not merely the escape bytes around it.
function reversedAt(line, text) {
	const prefix = line.slice(0, line.indexOf(text));
	let reversed = false;
	for (const match of prefix.matchAll(/\x1b\[([0-9;]*)m/g)) {
		for (const value of (match[1] || "0").split(";").map(Number)) {
			if (value === 0 || value === 27) reversed = false;
			else if (value === 7) reversed = true;
		}
	}
	return reversed;
}

test("Vim mode and voice are foreground-only, including pending commands", () => {
	for (const mode of ["INSERT", "NORMAL d_", "VISUAL", "V-LINE", "EX :wide界_"]) {
		const editor = makeEditor({ mode });
		frameEditor(editor, () => color("speed"), () => color("model"), () => color("microphone"));
		const lines = editor.render(90);
		assert.ok(stripVTControlCharacters(lines[0]).includes(mode));
		assert.ok(stripVTControlCharacters(lines[0]).includes("microphone"));
		assert.equal(reversedAt(lines[0], mode), false, mode);
		assert.equal(reversedAt(lines[0], "microphone"), false, mode);
		assert.equal(reversedAt(lines[1], "selection"), true, "selection should stay highlighted");
		assert.ok(lines.every((line) => visibleWidth(line) <= 90));
	}
});

test("host-coloured insert labels keep the border colour without reverse video", () => {
	const editor = makeEditor({ hostLabel: true });
	frameEditor(editor, () => undefined, () => undefined, () => color("microphone"));
	const top = editor.render(70)[0];
	assert.ok(top.includes(`${esc}34m INSERT `), "host foreground should be retained");
	assert.equal(reversedAt(top, "INSERT"), false);
	assert.equal(reversedAt(top, "microphone"), false);
});

test("insertion isolates voice from an unrelated inverse annotation at the splice", () => {
	const editor = makeEditor({ mode: "OTHER", vim: false });
	frameEditor(editor, () => undefined, () => undefined, () => color("microphone"));
	const top = editor.render(70)[0];
	assert.equal(reversedAt(top, "OTHER"), true);
	assert.equal(reversedAt(top, "microphone"), false);
});

test("bottom-positioned Vim labels, scroll hints and autocomplete are retained", () => {
	const editor = makeEditor({ mode: "NORMAL", position: "bottom", hint: "↑ 3" });
	frameEditor(editor, () => undefined, () => color("model"), () => color("voice"));
	const lines = editor.render(80);
	assert.ok(stripVTControlCharacters(lines[0]).includes("↑ 3"));
	assert.ok(stripVTControlCharacters(lines[2]).includes("NORMAL"));
	assert.equal(reversedAt(lines[2], "NORMAL"), false);

	const completing = makeEditor({ mode: "INSERT", completion: true });
	frameEditor(completing, () => undefined, () => undefined, () => color("voice"));
	const completed = completing.render(80);
	assert.ok(stripVTControlCharacters(completed[0]).includes("voice"));
	assert.ok(stripVTControlCharacters(completed[3]).includes("completion"));
});

test("narrow widths stay bounded and mouse coordinates follow the frame", () => {
	const editor = makeEditor({});
	frameEditor(editor, () => color("speed"), () => color("model"), () => color("microphone"));
	for (const width of [1, 6, 7, 12, 24, 40, 100]) {
		assert.ok(editor.render(width).every((line) => visibleWidth(line) <= width), `width ${width}`);
	}
	editor.render(80);
	assert.deepEqual(editor.handleMouse({ x: 10, width: 80 }), { x: 6, width: 74 });
	editor.render(6);
	assert.deepEqual(editor.handleMouse({ x: 3, width: 6 }), { x: 3, width: 6 });
});

test("voice uses discreet hold dots and keeps recording and transcription states", () => {
	const theme = { fg: (_token, text) => text };
	const voice = new VoiceIndicator();
	const now = Date.now;
	let time = 10000;
	Date.now = () => time;
	try {
		voice.setStatus("MIC HOLD");
		assert.equal(voice.label(theme), undefined);
		time += 350;
		const warmup = voice.label(theme);
		assert.match(warmup, /[●·]{5} hold/);
		assert.doesNotMatch(warmup, /[\uee00-\uee05]/);
		voice.setStatus("REC 0s");
		assert.match(voice.label(theme), /0:00/);
		voice.setStatus("STT...");
		assert.match(voice.label(theme), /transcribing/);
		voice.setStatus("MIC LOCAL");
		assert.equal(voice.label(theme), undefined);
	} finally {
		voice.reset();
		Date.now = now;
	}
});
