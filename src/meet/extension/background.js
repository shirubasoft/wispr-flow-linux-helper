// Wispr Flow Linux: Meet speaker names (service worker).
//
// Relays snapshots from the Meet content script to the Wispr Flow Linux
// helper, which Chrome starts as a native messaging host.
"use strict";

const HOST = "com.shirubasoft.wispr_flow_linux";
const RETRY_MS = 10000;

let native = null;
let failedAt = 0;

function nativePort() {
	if (native) return native;
	if (Date.now() - failedAt < RETRY_MS) return null;
	try {
		native = chrome.runtime.connectNative(HOST);
	} catch (_) {
		failedAt = Date.now();
		return null;
	}
	native.onDisconnect.addListener(() => {
		// Read lastError so Chrome doesn't log it as unchecked.
		void chrome.runtime.lastError;
		native = null;
		failedAt = Date.now();
	});
	return native;
}

chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== "meet") return;
	port.onMessage.addListener((message) => {
		const host = nativePort();
		if (!host) return;
		try {
			host.postMessage(message);
		} catch (_) {
			native = null;
			failedAt = Date.now();
		}
	});
});
