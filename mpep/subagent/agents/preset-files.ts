import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { rolesDir } from "../storage/paths.ts";
import {
	DEFAULT_STALL_TIMEOUT_SECONDS, ROLE_DEFAULTS, ROLE_NAMES, THINKING_LEVELS,
	defaultPreset, type RoleName,
} from "./presets.ts";

const statOptions = { bigint: true, throwIfNoEntry: false } as const;

/** Do not follow a redirected settings directory, including a junction to another cache. */
function settingsDirectory(): string {
	const dir = rolesDir();
	if (!fs.lstatSync(dir, statOptions)) fs.mkdirSync(dir, { recursive: true });
	if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Not a role settings directory: ${dir}`);
	return dir;
}

/** Count even dangling links as occupied names when deciding whether to ask. */
export function hasPresetFiles(): boolean {
	const dir = settingsDirectory();
	return ROLE_NAMES.some(name => fs.lstatSync(path.join(dir, `${name}.md`), statOptions) !== undefined);
}

function createPreset(target: string, name: RoleName): void {
	fs.writeFileSync(target, defaultPreset(name), { flag: "wx", mode: 0o600 });
}

/** A second loader may win the exclusive create. Read its settings rather than overwriting them. */
function ensurePreset(name: RoleName): string {
	const target = path.join(settingsDirectory(), `${name}.md`);
	if (!fs.lstatSync(target, statOptions)) {
		try { createPreset(target, name); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	return target;
}

export function seedPresets(): void {
	for (const name of ROLE_NAMES) {
		try { ensurePreset(name); }
		catch { /* An unavailable settings file never disables a built-in role. */ }
	}
}

interface RoleSettings {
	model?: string;
	thinking: string;
	stallTimeoutSeconds: number;
}

export function readRoleSettings(name: RoleName): RoleSettings {
	const settings: RoleSettings = {
		thinking: ROLE_DEFAULTS[name].thinking,
		stallTimeoutSeconds: DEFAULT_STALL_TIMEOUT_SECONDS,
	};
	try {
		const target = ensurePreset(name);
		const current = fs.lstatSync(target, statOptions);
		if (!current?.isFile()) return settings;

		const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
		const fd = fs.openSync(target, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
		let text: string;
		try {
			if (!samePresetFile(current, fs.fstatSync(fd, { bigint: true }))) return settings;
			text = fs.readFileSync(fd, "utf8");
		} finally { fs.closeSync(fd); }

		// Select fields explicitly. Neither unknown keys nor the Markdown body are executable policy.
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(text);
		const { model, thinking, stall_timeout_seconds: seconds } = frontmatter;
		if (typeof model === "string" && model.trim()) settings.model = model.trim();
		if (typeof thinking === "string" && THINKING_LEVELS.has(thinking)) settings.thinking = thinking;
		if (typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0) {
			settings.stallTimeoutSeconds = seconds;
		}
	} catch {
		// Leave malformed or inaccessible files intact for the user to repair.
	}
	return settings;
}

function samePresetFile(before: fs.BigIntStats, after: fs.BigIntStats | undefined): boolean {
	return after?.isFile() === true && before.dev === after.dev && before.ino === after.ino &&
		before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** Never truncate a linked inode. Publish a sibling only if the inspected file is still in place. */
function replacePreset(target: string, current: fs.BigIntStats, content: Buffer): boolean {
	const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
	const fd = fs.openSync(temporary, "wx", Number(current.mode & 0o777n));
	let published = false;
	try {
		try { fs.writeFileSync(fd, content); }
		finally { fs.closeSync(fd); }
		if (!samePresetFile(current, fs.lstatSync(target, statOptions))) return false;
		fs.renameSync(temporary, target);
		published = true;
		return true;
	} finally {
		if (!published) fs.unlinkSync(temporary);
	}
}

/** Only the reset command may replace existing settings, after interactive confirmation. */
export function resetPresets(overwrite: boolean): string[] {
	const dir = settingsDirectory();
	const failed: string[] = [];
	for (const name of ROLE_NAMES) {
		const file = `${name}.md`;
		const target = path.join(dir, file);
		try {
			const current = fs.lstatSync(target, statOptions);
			if (!current) {
				createPreset(target, name);
				continue;
			}
			if (overwrite && current.isFile() && replacePreset(target, current, Buffer.from(defaultPreset(name)))) {
				continue;
			}
		} catch {
			// Report individual failures without skipping the other two roles.
		}
		failed.push(file);
	}
	return failed;
}
