import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolveMediaPath } from "../../mpep/media-reader/tool/path.ts";

// Keep even the cwd synthetic. A path variant must never rewrite its parents.
const cwd = resolve("virtual\u3000workspace", "café");
const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

test("media paths: literal @ and unambiguous names need no speculative lookup", async () => {
	for (const name of ["@", "@archive/clip.mp4", "~draft.mp4", "recordings/track.wav"]) {
		const actual = await resolveMediaPath(name, cwd, undefined, async () => assert.fail("unexpected probe"));
		assert.equal(actual, resolve(cwd, name));
	}
});

test("media paths: original Unicode spelling wins over a plain-space sibling", async () => {
	for (const space of ["\u00a0", "\u2009", "\u202f", "\u205f", "\u3000"]) {
		const name = `@footage/sample${space}clip.mp4`;
		const written = resolve(cwd, name);
		const asked: string[] = [];
		const actual = await resolveMediaPath(name, cwd, undefined, async file => { asked.push(file); });
		assert.equal(actual, written);
		assert.deepEqual(asked, [written]);
	}
});

test("media paths: fallback order, decoded URL names and special characters match Pi read", async () => {
	for (const [name, target] of [
		["a\u00a0b.mp4", "a b.mp4"],
		["Capture d'écran.mp4", "Capture d’écran.mp4".normalize("NFD")],
		["100%# 10 PM.mp4", "100%# 10\u202fPM.mp4"],
		["a\u3000b 10 am.mp4", "a b 10\u202fam.mp4"],
	]) {
		// A URL is absolute, so even its parent segments are part of the input.
		const urlRoot = resolve(process.platform === "win32" ? "C:/virtual-url-root" : "/virtual-url-root");
		for (const [input, base] of [[name, cwd], [pathToFileURL(resolve(urlRoot, name)).href, urlRoot]]) {
			const written = resolve(base, name);
			const found = resolve(base, target);
			const asked: string[] = [];
			const actual = await resolveMediaPath(input, cwd, undefined, async file => {
				asked.push(file);
				if (file !== found) throw missing();
			});
			assert.equal(actual, found);
			assert.equal(asked[0], written);
			assert.equal(new Set(asked).size, asked.length);
		}
	}
});

test("media paths: try the written name's variants before changing Unicode spaces", async () => {
	const input = "café\u3000d'Art.mp4";
	const asked: string[] = [];
	await assert.rejects(resolveMediaPath(input, cwd, undefined, async file => {
		asked.push(file);
		throw missing();
	}), /unavailable/);
	const names = [input, input.replace("\u3000", " ")].flatMap(name => {
		const nfd = name.normalize("NFD");
		return [name, nfd, name.replace("'", "’"), nfd.replace("'", "’")];
	});
	assert.deepEqual(asked, names.map(name => resolve(cwd, name)));
});

test("media paths: an existing directory or dangling link wins; errors other than absence stop lookup", async () => {
	const input = "folder\u3000name/clip.mp4";
	const written = resolve(cwd, input);
	for (const entry of [{ isDirectory: () => true }, { isSymbolicLink: () => true }]) {
		assert.equal(await resolveMediaPath(input, cwd, undefined, async () => entry), written);
	}
	for (const code of ["EACCES", "EPERM", "ENOTDIR", "EIO"]) {
		const asked: string[] = [];
		await assert.rejects(resolveMediaPath(input, cwd, undefined, async file => {
			asked.push(file);
			throw Object.assign(new Error("private path"), { code });
		}), { message: "Local media file unavailable" });
		assert.deepEqual(asked, [written]);
	}
});

test("media paths: reject nonlocal and malformed names before any probe, and stop on abort", async () => {
	let probes = 0;
	for (const input of [
		"file://host/share/a.mp4", "file:///bad%00name", "file:///a%2Fb",
		"//host/share", "pipe:0", " https://host/video",
	]) {
		await assert.rejects(resolveMediaPath(input, cwd, undefined, async () => { probes++; }));
	}
	assert.equal(probes, 0);
	const controller = new AbortController();
	await assert.rejects(resolveMediaPath("a\u00a0b.mp4", cwd, controller.signal, async () => {
		probes++;
		controller.abort();
		throw missing();
	}), { name: "AbortError" });
	assert.equal(probes, 1);
});
