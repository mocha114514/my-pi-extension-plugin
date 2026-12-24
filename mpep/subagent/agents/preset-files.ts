/** Disk maintenance for the three reserved filenames. Discovery never writes. */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { getLocale, type Locale } from "../../shared/i18n/index.ts";
import { agentsDir, subagentRoot } from "../storage/paths.ts";
import { defaultPresetHeader, isLegacyPresetHeader, PRESET_FILES, presetBody, type PresetFile } from "./presets.ts";
import { isOutputSchema } from "./output-schema.ts";

const statOptions = { bigint: true, throwIfNoEntry: false } as const;

/** lstat includes dangling links. Only a missing entry counts as absent, not an I/O error. */
export function hasPresetFiles(): boolean {
	const dir = agentsDir();
	return PRESET_FILES.some(file => fs.lstatSync(path.join(dir, file), statOptions) !== undefined);
}

/**
 * Deleting even the entire agents directory must not opt back into initialization.
 * Claim the one-time migration exclusively, before touching any role: simultaneous
 * loaders must not both decide to recreate files or upgrade a user's header.
 * A manual reset also establishes this state if it runs before the first seed.
 */
function claimInitialization(): boolean {
	const marker = path.join(subagentRoot(), ".presets-initialized");
	if (fs.lstatSync(marker, statOptions)?.isFile()) return false;
	try {
		fs.writeFileSync(marker, "", { flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST" && fs.lstatSync(marker, statOptions)?.isFile()) return false;
		throw error;
	}
}

function factoryPreset(file: PresetFile, locale: Locale): Buffer {
	return Buffer.from(`${defaultPresetHeader(file, locale)}\n${presetBody(file, locale, true)}\n`);
}

function hasStructuredOutput(header: string): boolean {
	try {
		const { frontmatter } = parseFrontmatter<{ output?: unknown }>(header);
		return isOutputSchema(frontmatter.output);
	} catch {
		// A broken YAML document is not a reason to reset it. Discovery still rejects
		// the role; the disk prompt must not demand an unavailable submission tool.
		return false;
	}
}

function synchronizedPreset(file: PresetFile, locale: Locale, bytes: Buffer, initialize: boolean): Buffer | undefined {
	// Pi's parser normalizes line endings, strips the BOM and trims the body. Locate
	// the fences separately in a one-byte-per-character view so we can copy the
	// exact original prefix, even if the YAML or its UTF-8 encoding is damaged.
	const view = bytes.toString("latin1");
	const opening = /^(?:\xEF\xBB\xBF)?---[ \t]*(\r\n|\n|\r)/.exec(view);
	if (!opening) return undefined;
	const closing = /^---([^\r\n]*)(\r\n|\n|\r|$)/gm;
	closing.lastIndex = opening[0].length;
	const end = closing.exec(view);
	// Do not scan past an ambiguous fence to a horizontal rule in the body.
	if (!end || !/^[ \t]*$/.test(end[1])) return undefined;

	const header = bytes.subarray(0, closing.lastIndex);
	const raw = header.toString("utf8");
	if (initialize && isLegacyPresetHeader(file, raw)) return factoryPreset(file, locale);

	const newline = end[2] || opening[1];
	const gap = end[2] ? newline : newline + newline; // A closing fence at EOF has no terminator yet.
	const body = presetBody(file, locale, hasStructuredOutput(raw)).replaceAll("\n", newline);
	return Buffer.concat([header, Buffer.from(gap + body + newline)]);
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

type Operation = "initialize" | "sync" | "create" | "reset";

function updatePreset(dir: string, file: PresetFile, locale: Locale, operation: Operation): boolean {
	const target = path.join(dir, file);
	const current = fs.lstatSync(target, statOptions);
	if (!current) {
		if (operation !== "sync") fs.writeFileSync(target, factoryPreset(file, locale), { flag: "wx" });
		return true;
	}
	// A file may have appeared since the command checked for an empty directory.
	// Without confirmation even an apparent factory copy is not ours to replace.
	if (operation === "create" || !current.isFile()) return false;

	const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
	const fd = fs.openSync(target, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
	let bytes: Buffer;
	try {
		if (!samePresetFile(current, fs.fstatSync(fd, { bigint: true }))) return false;
		bytes = fs.readFileSync(fd);
	} finally { fs.closeSync(fd); }

	const next = operation === "reset"
		? factoryPreset(file, locale)
		: synchronizedPreset(file, locale, bytes, operation === "initialize");
	if (!next) return false;
	if (bytes.equals(next)) return samePresetFile(current, fs.lstatSync(target, statOptions));
	return replacePreset(target, current, next);
}

function updatePresets(request: "seed" | "create" | "reset"): string[] {
	let dir: string;
	let locale: Locale;
	let operation: Operation;
	try {
		dir = agentsDir();
		locale = getLocale();
		fs.mkdirSync(dir, { recursive: true });
		if (!fs.lstatSync(dir).isDirectory()) return [...PRESET_FILES];
		const first = claimInitialization();
		operation = request === "seed" ? (first ? "initialize" : "sync") : request;
	} catch {
		// An inaccessible marker is not evidence of a first run.
		return [...PRESET_FILES];
	}

	const failed: string[] = [];
	for (const file of PRESET_FILES) {
		try {
			if (updatePreset(dir, file, locale, operation)) continue;
		} catch {
			// Keep failures local: still attempt the other two files.
		}
		failed.push(file);
	}
	return failed;
}

/** Loading is best-effort. After initialization, missing roles stay deleted. */
export function seedPresets(): void {
	updatePresets("seed");
}

/** The caller must have confirmed replacement before passing overwrite=true. */
export function resetPresets(overwrite: boolean): string[] {
	return updatePresets(overwrite ? "reset" : "create");
}
