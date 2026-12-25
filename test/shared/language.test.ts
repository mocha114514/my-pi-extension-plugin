import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const agentDir = join(import.meta.dirname, randomUUID());
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const { default: register } = await import("../../mpep/language/index.ts");
const { getLanguageMode, getLocale, t } = await import("../../mpep/shared/i18n/index.ts");

test("language selection only publishes a confirmed, successfully saved preference", async context => {
	// Keep both the settings file and its temporary replacement entirely in memory.
	const settings = join(agentDir, "mpep-cache", "settings.json");
	let disk = JSON.stringify({ language: "zh-CN", other: 42 });
	let staged: string | undefined;
	let failSave = false;
	let writes = 0;
	const read = fs.readFileSync;
	context.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] === settings) return disk;
		return read(...args);
	});
	context.mock.method(fs, "mkdirSync", () => undefined);
	context.mock.method(fs, "writeFileSync", (_file: string, text: string) => {
		writes++;
		if (failSave) throw new Error("simulated write failure");
		staged = text;
	});
	context.mock.method(fs, "renameSync", (_file: string, target: string) => {
		assert.equal(target, settings);
		assert.ok(staged);
		disk = staged;
	});
	context.mock.method(fs, "rmSync", () => { staged = undefined; });
	syncBuiltinESMExports();
	try {
		let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
		register({ registerCommand(_name, options) { command = options.handler; } } as ExtensionAPI);
		let reloads = 0;
		const notices: string[] = [];
		const open = (select: (labels: string[]) => string | undefined) => command("", {
			hasUI: true,
			isIdle: () => true,
			ui: {
				select: async (_title: string, labels: string[]) => select(labels),
				notify: (message: string) => notices.push(message),
			},
			reload: async () => { reloads++; },
		} as unknown as ExtensionCommandContext);

		// Another window changed the preference. Show its marker, but keep our live locale.
		disk = JSON.stringify({ language: "en", other: 42 });
		await open(labels => {
			assert.equal(getLocale(), "zh-CN");
			assert.ok(labels.includes("[x] English"));
			return undefined;
		});
		await open(labels => labels.find(label => label.startsWith("[x]")));
		assert.equal(getLanguageMode(), "zh-CN");

		disk = "{";
		await open(() => assert.fail("invalid settings must not open a selector"));
		assert.equal(getLanguageMode(), "zh-CN");
		assert.deepEqual(notices, [t("language.readFailed")]);
		assert.equal(writes, 0);

		disk = JSON.stringify({ language: "auto", other: 42 });
		const english = (labels: string[]) => labels.find(label => label.endsWith("English"));
		failSave = true;
		await open(english);
		assert.equal(getLanguageMode(), "zh-CN");
		assert.equal(notices.at(-1), t("language.saveFailed"));
		assert.equal(reloads, 0);

		failSave = false;
		await open(english);
		assert.deepEqual(JSON.parse(disk), { language: "en", other: 42 });
		assert.equal(getLanguageMode(), "en");
		assert.equal(reloads, 1);
	} finally {
		context.mock.restoreAll();
		syncBuiltinESMExports();
	}
});
