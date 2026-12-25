import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { tryWriteClaim } from "../shared/write-claim.ts";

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

function tryPluginWrite(directory: string, changes: Record<string, boolean>): boolean {
	const file = join(directory, PLUGINS_FILE);
	const claim = tryWriteClaim(directory, STAGE);
	if (!claim) return false;
	try {
		const previous = readPreferences(file) ?? { version: 1, enabled: {} };
		const next = { ...previous, enabled: { ...previous.enabled, ...changes } };
		writeFileSync(claim.fd, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		claim.publish(file);
		return true;
	} finally {
		claim.release();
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
