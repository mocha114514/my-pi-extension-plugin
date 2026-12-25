import { randomInt, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";

export interface RegistryItem {
	id: string;
	name: string;
	path: string;
	desc: string;
	enabled: boolean;
}
interface Preferences extends Record<string, unknown> {
	version: 1;
	enabled: Record<string, boolean>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readRegistry(): RegistryItem[] {
	const file = fileURLToPath(new URL("./registry.json", import.meta.url));
	const value: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!Array.isArray(value) || !value.every(item => isRecord(item) &&
		["id", "name", "path", "desc"].every(key => typeof item[key] === "string") && typeof item.enabled === "boolean") ||
		new Set(value.map(item => item.id)).size !== value.length) throw new Error(t("manager.invalidRegistry"));
	return value;
}

function readPreferences(file: string): Preferences | undefined {
	let text: string;
	try { text = readFileSync(file, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
	try {
		const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
		if (!isRecord(value) || value.version !== 1 || !isRecord(value.enabled) ||
			!Object.values(value.enabled).every(enabled => typeof enabled === "boolean")) throw new Error("Invalid preferences");
		return value as Preferences;
	} catch { throw new Error(t("manager.invalidPreferences")); }
}

const SAVE_WAIT_MS = 50;
const MAX_ATTEMPTS = 10;
const PLUGINS_FILE = "plugins.json";
const STAGE = `${PLUGINS_FILE}.pending`;

// Local filesystem and a single host/PID namespace only. A live, reused or
// inaccessible PID is not evidence of a crash. Never reclaim another name.
function writerIsGone(suffix: string): boolean {
	const match = /^([1-9]\d{0,9})\.[0-9a-f]{32}$/.exec(suffix);
	if (!match) return false;
	const pid = Number(match[1]);
	if (pid === process.pid || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function soleWriter(directory: string, own: string): boolean {
	let visible = false;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === own) {
			visible = entry.isFile();
			continue;
		}
		if (entry.name === STAGE) return false; // A fixed claim carries no PID evidence.
		if (!entry.name.startsWith(`${STAGE}.`)) continue;
		if (!entry.isFile() || !writerIsGone(entry.name.slice(STAGE.length + 1))) return false;
	}
	return visible;
}

function tryPluginWrite(directory: string, changes: Record<string, boolean>): boolean {
	const file = join(directory, PLUGINS_FILE);
	const name = `${STAGE}.${process.pid}.${randomUUID().replaceAll("-", "")}`;
	const pending = join(directory, name);
	const fd = openSync(pending, "wx", 0o600);
	let published = false;
	try {
		try {
			// Publish before scanning, and keep the claim visible through rename.
			// A later writer either sees us and yields, or reads our committed patch.
			if (!soleWriter(directory, name)) return false;
			const previous = readPreferences(file) ?? { version: 1, enabled: {} };
			const next = { ...previous, enabled: { ...previous.enabled, ...changes } };
			writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		} finally {
			closeSync(fd);
		}
		renameSync(pending, file);
		published = true;
		return true;
	} finally {
		if (!published) unlinkSync(pending);
	}
}

export function writePluginStates(changes: Record<string, boolean>): void {
	const directory = getCacheDir();
	mkdirSync(directory, { recursive: true });
	const deadline = performance.now() + SAVE_WAIT_MS;
	const pause = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		if (tryPluginWrite(directory, changes)) return;

		// Both contenders may have withdrawn. Jitter only after releasing our
		// own file, and bound the synchronous panel wait even under contention.
		const remaining = deadline - performance.now();
		if (remaining <= 0 || attempt === MAX_ATTEMPTS) break;
		Atomics.wait(pause, 0, 0, Math.min(remaining, randomInt(1, 10)));
	}
	throw new Error(`EBUSY: cannot confirm exclusive write access to ${join(directory, PLUGINS_FILE)}`);
}

export function loadRegistry(): RegistryItem[] {
	const items = readRegistry();
	const preferences = readPreferences(join(getCacheDir(), PLUGINS_FILE));
	return items.map(item => ({ ...item, enabled: preferences && Object.hasOwn(preferences.enabled, item.id)
		? preferences.enabled[item.id] : item.enabled }));
}

/** Evaluated at extension load, never on each render or message. */
export function isPluginEnabled(id: string): boolean {
	return loadRegistry().find(item => item.id === id)?.enabled ?? true;
}
