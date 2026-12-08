// Wispr Flow Linux: Meet speaker names (content script).
//
// Reads Google Meet's participant tiles twice a second and reports who is
// speaking to the extension's service worker, which relays it to the Wispr
// Flow Linux helper over native messaging. Nothing leaves this machine.
//
// The tile root is `div.oZRSLe[data-participant-id]`. Two signals say who
// is talking (measured on Meet, 2026-12):
//
// * LEVEL: each tile has an audio-level element `.IisKdb`. Its level class
//   changes about once a second while the person talks and becomes `gjg47c`
//   about a second after they stop. This is the "speaking now" signal.
// * MARKER: Meet's active-speaker frame, `.kssMZb`, the class Wispr Flow's
//   Windows helper reads. It moves about 2s after a new person starts and
//   stays on the last speaker through silence, so it is only a fallback for
//   when Meet stops rendering level elements.
"use strict";

const TILE = "div.oZRSLe[data-participant-id]";
const LEVEL = ".IisKdb";
const LEVEL_SILENT = "gjg47c";
const MARKER = ".kssMZb";
// Icon ligatures only the local participant's tile has (not translated).
const SELF_ICONS = new Set(["visual_effects", "frame_person"]);
const INTERVAL_MS = 500;

function tileName(tile) {
	for (const span of tile.querySelectorAll("span.notranslate")) {
		const text = span.textContent.trim();
		if (text) return text;
	}
	return null;
}

function tileIsSelf(tile) {
	for (const icon of tile.querySelectorAll("i")) {
		if (SELF_ICONS.has(icon.textContent.trim())) return true;
	}
	return false;
}

// true / false from the tile's level element, or null if it has none.
function tileLevelSpeaking(tile) {
	const levels = tile.querySelectorAll(LEVEL);
	if (levels.length === 0) return null;
	for (const level of levels) {
		if (!level.classList.contains(LEVEL_SILENT)) return true;
	}
	return false;
}

// One entry per participant: the same person can have several tiles.
function snapshot() {
	const byId = new Map();
	let sawLevel = false;
	for (const tile of document.querySelectorAll(TILE)) {
		const id = tile.getAttribute("data-participant-id");
		const name = tileName(tile);
		if (!id || !name) continue;
		const entry = byId.get(id) || {
			name,
			self: false,
			level: false,
			marker: false,
		};
		const level = tileLevelSpeaking(tile);
		if (level !== null) sawLevel = true;
		entry.self = entry.self || tileIsSelf(tile);
		entry.level = entry.level || level === true;
		entry.marker = entry.marker || tile.querySelector(MARKER) !== null;
		byId.set(id, entry);
	}
	if (byId.size === 0) return null;
	const people = [...byId.values()];
	const self = people.find((p) => p.self);
	const others = people.filter((p) => !p.self);
	const speaking = others.filter((p) => (sawLevel ? p.level : p.marker));
	return {
		type: "meet",
		ts: Date.now(),
		selfName: self ? self.name : null,
		participants: others.map((p) => p.name),
		speaking: speaking.map((p) => p.name),
		signal: sawLevel ? "level" : "marker",
	};
}

let port = null;

function send(message) {
	if (!port) {
		port = chrome.runtime.connect({ name: "meet" });
		port.onDisconnect.addListener(() => {
			port = null;
		});
	}
	port.postMessage(message);
}

const timer = setInterval(() => {
	// The extension was reloaded or removed: this copy is orphaned.
	if (!chrome.runtime || !chrome.runtime.id) {
		clearInterval(timer);
		return;
	}
	const snap = snapshot();
	if (!snap) return;
	try {
		send(snap);
	} catch (_) {
		port = null;
	}
}, INTERVAL_MS);
