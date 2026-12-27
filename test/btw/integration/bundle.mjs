import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** Observe the actual adapter imports without installing a resolution hook.
 * In the bundle, the disk module used by unbundled sends must stay unused. */
export function observeAdapter() {
	const ids = new Set();
	const record = ({ id }) => ids.add(id);
	const channel = "tracing:module.require:start";
	subscribe(channel, record);
	return () => {
		unsubscribe(channel, record);
		const disk = name => fileURLToPath(import.meta.resolve(`@earendil-works/pi-ai/api/${name}`));
		assert.ok(ids.has(disk("openai-responses-shared")), "missing structural oracle");
		assert.ok(!ids.has(disk("openai-responses")), "unexpected disk sender");
	};
}

/** Faults affect a single isolated child's observations after the real
 * bundle has loaded. Never write a package, redirect an import or replace
 * an SDK function. Check that the intended evidence was actually read. */
export async function rejectedSource(h, scenario) {
	const original = fs.readFileSync;
	const stringify = JSON.stringify;
	const owner = fileURLToPath(new URL("../package.json", import.meta.resolve("@earendil-works/pi-coding-agent")));
	const encoder = fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/api/openai-responses-shared"));
	let changed = 0;
	if (scenario === "bundle-override") {
		process.env.PI_PACKAGE_DIR = "untrusted-relative-assets";
	} else if (scenario === "bundle-main-drift") {
		// Change only the outgoing main POST. The session still holds the
		// original user message, so the structural proof must not match.
		JSON.stringify = (value, ...args) => {
			const encoded = stringify(value, ...args);
			if (!value?.stream || !Array.isArray(value.input) || !encoded.includes("Original request")) return encoded;
			changed++;
			return encoded.replace("Original request", "Changed on wire");
		};
	} else {
		fs.readFileSync = (path, ...options) => {
			const data = original(path, ...options);
			if (scenario === "bundle-dependency" && path === owner && typeof data === "string") {
				const manifest = JSON.parse(data);
				manifest.dependencies["@earendil-works/pi-ai"] = "^1.11.0";
				changed++;
				return JSON.stringify(manifest);
			}
			if (scenario === "bundle-encoder" && path === encoder && Buffer.isBuffer(data)) {
				changed++;
				return Buffer.concat([data, Buffer.from(" ")]);
			}
			return data;
		};
		syncBuiltinESMExports();
	}
	try {
		h.wire.plan("Main remains available");
		await h.session.prompt("Original request");
		await h.shown("Main remains available");
		if (scenario !== "bundle-override") assert.ok(changed > 0);
		if (scenario === "bundle-main-drift") {
			assert.match(stringify(h.wire.calls[0].body.input), /Changed on wire/);
			assert.match(stringify(h.manager.getBranch()), /Original request/);
		}
		h.button("btw");
		await h.shown("No reliable context");
		h.input("Untrusted source\r");
		h.click("[ Send ]");
		await tick();
		assert.equal(h.wire.calls.length, 1);
	} finally {
		delete process.env.PI_PACKAGE_DIR;
		JSON.stringify = stringify;
		fs.readFileSync = original;
		syncBuiltinESMExports();
	}
}

/** Change only the serialized side request, not the transcript or expected
 * encoding. The final check must run on every send, even on an old lease. */
export async function rejectDrift(h, via) {
	const stringify = JSON.stringify;
	const count = h.wire.calls.length;
	let changed = 0;
	h.button("btw");
	await h.shown("Fresh reply");
	JSON.stringify = function (value, ...args) {
		const encoded = stringify(value, ...args);
		// Select the final serialization after cache attestation, not the
		// SDK's earlier serialization with the side session's private key.
		if (value?.tool_choice !== "none" || value.prompt_cache_key !== h.manager.getSessionId() ||
			!value.stream || !Array.isArray(value.input)) return encoded;
		const body = JSON.parse(encoded);
		if (via === "http") body.input.pop();
		else body.tools.reverse();
		changed++;
		return stringify(body);
	};
	try {
		h.input("Reject altered output\r");
		await h.shown("Reply failed.");
		assert.equal(changed, 1);
		assert.equal(h.wire.calls.length, count);
	} finally {
		JSON.stringify = stringify;
	}
	h.input("\x1b");
}

/** The shared conversation already cancels a side reply under a live main
 * stream. Exercise the reverse direction with the same pinned background. */
export async function abortMain(h, via) {
	h.wire.plan("Second main stream", "Cancelled main");
	const main = h.session.prompt("Next main request");
	await h.shown("Second main stream");
	h.button("btw");
	await h.shown("Fresh reply");
	const fragment = via === "http" ? "Independent res" : "Still running";
	const finish = h.wire.plan(fragment, "Independent result");
	h.input("Stay independent\r");
	await h.shown(fragment);
	if (via === "http") assert.doesNotMatch(h.screen(), /Independent result/);
	const side = h.wire.calls.at(-1);
	assert.equal(side.via, via);
	assert.doesNotMatch(JSON.stringify(side.body.input), /Second main stream|Reject altered output/);
	await h.session.abort();
	await main;
	assert.equal(h.session.isStreaming, false);
	assert.equal(side.cancelled(), false);
	finish();
	await h.shown("Independent result");
	assert.doesNotMatch(JSON.stringify(h.manager.getBranch()), /Stay independent|Independent result/);
}
