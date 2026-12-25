import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { collectSession, type ExportModel } from "../../mpep/export/collect.ts";
import { renderExport } from "../../mpep/export/render.ts";

// Each file runs in a separate test worker. Never consult the installed agent profile.
process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const { default: register, pageLabels, resolveExportOptions, writeDefaultExport } = await import("../../mpep/export/index.ts");
const { FALLBACK_PALETTE } = await import("../../mpep/export/palette.ts");
const labels = pageLabels();

function render(model: ExportModel): string {
	return renderExport({ model, labels, lang: "en", title: "Synthetic", palette: FALLBACK_PALETTE });
}

function commandContext(hasUI: boolean, choice?: number) {
	const notices: string[] = [];
	let prompts = 0;
	let reads = 0;
	const ctx = {
		mode: hasUI ? "rpc" : "print",
		hasUI,
		ui: {
			select: async (_title: string, options: string[]) => {
				prompts++;
				return choice === undefined ? undefined : options[choice];
			},
			notify: (message: string) => notices.push(message),
		},
		sessionManager: { getBranch: () => { reads++; return []; } },
	} as unknown as ExtensionCommandContext;
	return { ctx, notices, prompts: () => prompts, reads: () => reads };
}

test("export selects a mode with UI or requires an explicit flag; preserves path and --no-open", async () => {
	const rpc = commandContext(true, 0);
	assert.deepEqual(await resolveExportOptions("out.html --no-open", rpc.ctx), {
		path: "out.html", open: false, mode: "share",
	});
	assert.equal((await resolveExportOptions("", commandContext(true, 1).ctx))?.mode, "archive");
	assert.equal((await resolveExportOptions("--archive", rpc.ctx))?.mode, "archive");
	assert.equal(rpc.prompts(), 1);
	const headless = commandContext(false);
	assert.deepEqual(await resolveExportOptions("--no-open --share result.html", headless.ctx), {
		path: "result.html", open: false, mode: "share",
	});
	assert.equal((await resolveExportOptions("--archive", headless.ctx))?.open, true);
	for (const args of ["--archive --share", "--unknown", "one.html two.html"]) {
		await assert.rejects(resolveExportOptions(args, headless.ctx), /--share.*--archive/);
	}
	assert.equal(headless.prompts(), 0);
});

test("export treats a fully quoted path as one literal argument in any flag order", async () => {
	const headless = commandContext(false);
	const windows = String.raw`C:\Project Files\O'Brien\two  spaces\notes.html`;
	assert.deepEqual(await resolveExportOptions(`--archive "${windows}" --no-open`, headless.ctx), {
		path: windows, mode: "archive", open: false,
	});
	const literal = String.raw`\\server\My Reports\$HOME & %TEMP% (copy).html`;
	assert.deepEqual(await resolveExportOptions(`'${literal}' --no-open --share`, headless.ctx), {
		path: literal, mode: "share", open: false,
	});
	assert.deepEqual(await resolveExportOptions(`--no-open --share "folder/--archive draft.html"`, headless.ctx), {
		path: "folder/--archive draft.html", mode: "share", open: false,
	});
	assert.equal((await resolveExportOptions(`--archive O'Brien.html`, headless.ctx))?.path, "O'Brien.html");
	assert.equal((await resolveExportOptions(`--share "plain.html"`, headless.ctx))?.path, "plain.html");
	assert.equal(headless.prompts(), 0);
	const interactive = commandContext(true, 0);
	assert.deepEqual(await resolveExportOptions(`"my report.html"`, interactive.ctx), {
		path: "my report.html", mode: "share", open: true,
	});
	assert.equal(interactive.prompts(), 1);
});

test("export rejects malformed quotes and multiple paths before mode selection", async () => {
	const rpc = commandContext(true, 0);
	for (const args of [
		`"unfinished`, `'unfinished`, `"mismatch'`, `trailing"`, `trailing'`,
		`""`, `''`, `"   "`, `part"quoted".html`, `"a"suffix`, `'a''b'`,
		`"a"--share`, `"first path" second`, `one 'second path'`, `"--archive"`,
		`--share "out file" --archive`, `--unknown 'out file'`,
	]) {
		await assert.rejects(resolveExportOptions(args, rpc.ctx), /--share.*--archive/, args);
	}
	assert.equal(rpc.prompts(), 0);
	assert.equal(rpc.reads(), 0);
});

test("default exports claim distinct names in the same second without changing earlier files", t => {
	const parent = join("vb-test", "export");
	mkdirSync(parent, { recursive: true });
	const cwd = mkdtempSync(join(parent, "collision-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const now = new Date("2026-01-02T03:04:05.678Z");
	const contents = ["share", "archive", "next"];
	const paths = contents.map(html => writeDefaultExport(cwd, html, now));
	assert.deepEqual(paths, ["", "-1", "-2"].map(suffix => join(cwd, `mpep-session-2026-01-02T03-04-05${suffix}.html`)));
	assert.deepEqual(paths.map(path => readFileSync(path, "utf8")), contents);
});

test("export cancellation and missing noninteractive mode stop before reading the branch", async () => {
	let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	register({
		registerCommand(name, command) {
			assert.equal(name, "m-export");
			handler = command.handler;
		},
	} as ExtensionAPI);
	const cancel = commandContext(true);
	await handler("--no-open", cancel.ctx);
	assert.equal(cancel.prompts(), 1);
	assert.equal(cancel.reads(), 0);
	assert.deepEqual(cancel.notices, []);
	const headless = commandContext(false);
	await handler("out.html", headless.ctx);
	assert.equal(headless.reads(), 0);
	assert.equal(headless.prompts(), 0);
	assert.match(headless.notices[0], /--share.*--archive/);
});

// Minimal append-only records also let us exercise unknown roles and absent display flags.
function branch(...records: Record<string, unknown>[]): SessionEntry[] {
	return records.map((record, index) => ({
		id: String(index), parentId: index ? String(index - 1) : null,
		timestamp: "2026-01-01T00:00:00Z", ...record,
	})) as SessionEntry[];
}

const message = (role: string, fields: Record<string, unknown>) => ({ type: "message", message: { role, ...fields } });
const text = (text: string) => ({ type: "text", text });
const call = (id: string, name = "read") => ({ type: "toolCall", id, name, arguments: { path: "visible-path" } });
const assistant = (...content: unknown[]) => message("assistant", { content, stopReason: "stop" });
const result = (toolCallId: string, output: string, toolName = "read", extra = {}) => message("toolResult", {
	toolCallId, toolName, content: [text(output)], isError: false, ...extra,
});

test("export keeps explicit writes distinct from exclusive default names in memory", async t => {
	let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	register({ registerCommand(_name, command) { handler = command.handler; } } as ExtensionAPI);
	const { ctx } = commandContext(false);
	// The NUL makes the synthetic root unusable by the filesystem even if a mock breaks.
	const cwd = resolve("synthetic\0export");
	Object.assign(ctx.sessionManager, {
		getCwd: () => cwd,
		getSessionName: () => "synthetic",
		getBranch: () => branch(assistant(text("answer"))),
	});
	const assets = await import("../../mpep/export/assets.ts");
	const browser = await import("../../mpep/export/open.ts");
	t.mock.method(assets, "readExportLibraries", () => ({}));
	const open = t.mock.method(browser, "openInBrowser", async () => false);
	t.mock.method(fs, "mkdirSync", () => undefined);
	const writes = t.mock.method(fs, "writeFileSync", () => undefined);
	// The command uses named imports of the built-ins, not the default object.
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	syncBuiltinESMExports();

	await handler(`--share "my reports/O'Brien.html" --no-open`, ctx);
	await handler("--no-open --archive", ctx);
	assert.equal(open.mock.callCount(), 0);
	assert.equal(writes.mock.callCount(), 2);
	const [explicit, automatic] = writes.mock.calls.map(call => call.arguments);
	assert.equal(explicit[0], join(cwd, "my reports", "O'Brien.html"));
	assert.equal(explicit[2], "utf8");
	assert.match(String(automatic[0]), /mpep-session-.*\.html$/);
	assert.deepEqual(automatic[2], { encoding: "utf8", flag: "wx" });
});

test("export keeps clean final answers outside the fold despite invisible trailing blocks", () => {
	const code = "    const value = 42;\n    return value;  \n";
	const blank = { type: "thinking", thinking: " \n\t", thinkingSignature: "opaque" };
	const entries = branch(
		assistant(text("progress"), call("read")), result("read", "ok"),
		assistant({ type: "thinking", thinking: "work" }, text("Answer:"), blank, text("  "), text(code), blank, text("\n")),
	);
	for (const mode of ["share", "archive"] as const) {
		const model = collectSession(entries, mode);
		const [run] = model.blocks;
		assert.ok(run.kind === "run");
		assert.deepEqual(run.answer, ["Answer:", code]);
		assert.deepEqual(run.items.map(item => item.kind), ["text", "tool", "thinking"]);
		assert.equal(run.thinking, 1);
		assert.equal(run.foldable, true);
		if (mode === "archive") assert.deepEqual(JSON.parse(model.archive!), entries);
	}
	for (const tail of [text(""), text(" \t"), { type: "thinking", thinking: "" }, blank]) {
		const [direct] = collectSession(branch(assistant(text(code), tail)), "share").blocks;
		assert.ok(direct.kind === "run");
		assert.deepEqual(direct.answer, [code]);
		assert.equal(direct.foldable, false);
	}
});

test("export never promotes process text across real boundaries or an unsuccessful stop", () => {
	for (const boundary of [call("id"), { type: "thinking", thinking: "real work" }, { type: "unknown" }]) {
		const [run] = collectSession(branch(assistant(text("work"), boundary, text(" "))), "share").blocks;
		assert.ok(run.kind === "run");
		assert.deepEqual(run.answer, []);
		assert.deepEqual(run.items[0], { kind: "text", text: "work" });
	}
	for (const stopReason of ["error", "aborted", "length", "toolUse"]) {
		const entries = branch(message("assistant", {
			content: [text("partial"), text(" ")], stopReason, errorMessage: "stopped",
		}));
		const [run] = collectSession(entries, "share").blocks;
		assert.ok(run.kind === "run");
		assert.deepEqual(run.answer, []);
		assert.deepEqual(run.items, [{ kind: "text", text: "partial" }]);
		assert.equal(run.notice, stopReason === "toolUse" ? undefined : "stopped");
	}
});

// Decode only the text entities emitted by the exporter. Compare the archive
// separately so its JSON and the page's label dictionary cannot mask missing UI.
function preText(source: string): string {
	assert.doesNotMatch(source, /[<>\r]/);
	return source
		.replaceAll("&#13;", "\r")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&amp;", "&");
}

function bashTimeline(entries: SessionEntry[], mode: "share" | "archive") {
	const original = JSON.stringify(entries, null, 2);
	const model = collectSession(entries, mode);
	const html = render(model);
	const transcript = html.split('<div id="transcript">')[1].split("<footer")[0];
	const [timeline, archive] = transcript.split('<section class="block archive"');
	assert.equal(JSON.stringify(entries, null, 2), original);
	assert.doesNotMatch(timeline, /INTERNAL_BASH/);
	if (mode === "archive") {
		assert.equal(model.archive, original);
		const raw = archive.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/);
		assert.ok(raw);
		assert.equal(preText(raw[1]), original);
	} else {
		assert.equal(archive, undefined);
		assert.doesNotMatch(JSON.stringify(model), /INTERNAL_BASH/);
		assert.doesNotMatch(html, /INTERNAL_BASH/);
	}
	return timeline;
}

for (const mode of ["share", "archive"] as const) {
	test(`${mode}: Bash stays literal in the timeline without changing normal Markdown or tool results`, () => {
		const command = "  `literal`  <tag> & \"quotes\" 'single'\n\t$& $` $'  ";
		const output = "\n# **heading**\r\n\t```html\n</pre><script>inert()</script>\n```\n" +
			"[link](javascript:inert) ![image](https://invalid.example/fake) <img onerror='inert()'> &lt;  \n";
		const whitespace = "  \t\n  \n";
		const entries = branch(
			message("bashExecution", { command, output, exitCode: 0, cancelled: false, truncated: false }),
			message("bashExecution", { command: "blank", output: whitespace }),
			message("bashExecution", { command: "empty  ", output: "" }),
			message("user", { content: "$ **user**" }),
			assistant(call("tool", "bash")), result("tool", "**tool** <tag>", "bash"),
			assistant(text("**answer**")),
		);
		const timeline = bashTimeline(entries, mode);
		const users = Array.from(timeline.matchAll(/<section class="block user"[\s\S]*?<\/section>/g), match => match[0]);
		assert.equal(users.length, 4);
		for (const [index, expected] of [`$ ${command}\n${output}`, `$ blank\n${whitespace}`, "$ empty  "].entries()) {
			const section = users[index];
			assert.ok(section.includes(`id="b-${index}" data-user="1"`));
			assert.doesNotMatch(section, /data-md|<script|<img|<a\b/);
			const literal = section.match(/<\/time><\/div><pre>([\s\S]*)<\/pre><\/section>$/);
			assert.ok(literal);
			assert.equal(preText(literal[1]), expected);
		}
		assert.ok(users[3].includes('<div class="md" data-md>$ **user**</div>'));
		assert.ok(timeline.includes('<div class="md" data-md>**answer**</div>'));
		assert.ok(timeline.includes('<pre class="out">**tool** &lt;tag&gt;</pre>'));
	});

	test(`${mode}: Bash statuses come only from explicit metadata and never displace each other`, () => {
		const base = {
			command: "same", output: "cancelled, truncated, exit 7",
			fullOutputPath: "INTERNAL_BASH_PATH", fullOutputError: "INTERNAL_BASH_ERROR",
		};
		const exit = (code: number) => labels.bashExitCode.replace("{code}", String(code));
		assert.match(exit(7), /7/);
		const cases = [
			[{ exitCode: 0, cancelled: false, truncated: false }, ""],
			[{ exitCode: 7 }, exit(7)],
			[{ cancelled: true }, labels.bashCancelled],
			[{ truncated: true }, labels.bashTruncated],
			[
				{ exitCode: 130, cancelled: true, truncated: true },
				[exit(130), labels.bashCancelled, labels.bashTruncated].join(" · "),
			],
			[{}, ""],
			[{ exitCode: "7", cancelled: "false", truncated: 1 }, ""],
			[{ exitCode: 0.5 }, ""],
		] as const;
		const entries = branch(...cases.map(([fields]) => message("bashExecution", { ...base, ...fields })));
		const timeline = bashTimeline(entries, mode);
		const rows = Array.from(timeline.matchAll(/<\/time>(.*?)<\/div><pre>(.*?)<\/pre>/gs));
		assert.equal(rows.length, cases.length);
		for (const [index, [, expected]] of cases.entries()) {
			const [, status, literal] = rows[index];
			assert.equal(status, expected ? `<span class="tag">${expected}</span>` : "");
			assert.equal(literal, `$ ${base.command}\n${base.output}`);
		}
	});
}

function tools(model: ExportModel) {
	return model.blocks.flatMap(block => block.kind === "run" ? block.items : []).filter(item => item.kind === "tool");
}

const nestedCalls = {
	complete: false,
	calls: [
		{ id: "n1", name: "inner", arguments: { path: "INTERNAL_ARGUMENT" }, status: "ok", durationMs: 0 },
		{ id: "n2", name: "inner", argumentsBytes: 8192, status: "error", error: "INTERNAL_ERROR" },
		{ id: "n3", name: "inner", status: "unfinished" },
	],
};

const records = branch(
	message("user", { content: [text("original-user"), { type: "image", data: "INTERNAL_MEDIA" }] }),
	assistant({ type: "thinking", thinking: "visible-thinking" }, call("t")),
	{ type: "custom", customType: "INTERNAL_LIST", data: { state: "INTERNAL_STATE" } },
	{ type: "custom_message", customType: "tips", display: false, content: "INTERNAL_TIPS" },
	{ type: "custom_message", customType: "missing", content: "INTERNAL_DEFAULT" },
	message("custom", { customType: "hidden", display: false, content: "INTERNAL_ROLE" }),
	message("system", { content: "INTERNAL_PROMPT" }),
	message("unknown", { content: "INTERNAL_UNKNOWN" }),
	result("t", "visible-output", "read", { nestedCalls, usage: { input: 5 }, details: "INTERNAL_RESULT" }),
	assistant(text("visible-answer")),
	{ type: "custom_message", customType: "notice", display: true, content: "visible-notice", details: "INTERNAL_DETAILS" },
	message("custom", { customType: "role", display: true, content: "visible-role", details: "INTERNAL_EXTRA" }),
	message("bashExecution", { command: "echo visible-bash", output: "visible-bash", excludeFromContext: true }),
	{ type: "compaction", summary: "visible-summary", tokensBefore: 25, firstKeptEntryId: "1", details: "INTERNAL_CHECKPOINT" },
	{ type: "branch_summary", summary: "visible-branch", fromId: "0" },
	{ type: "context_edit", targetId: "0", replacement: null },
	{ type: "context_edit", targetId: "0", replacement: { content: "INTERNAL_REPLACEMENT" } },
	{ type: "context_edit", targetId: "1", replacement: null },
	{ type: "context_edit", targetId: "8", replacement: null },
	{ type: "label", targetId: "1", label: "INTERNAL_LABEL</code></pre><script>injected()</script>" },
);

test("share omits internal records from the model and the entire HTML, without fragmenting runs", () => {
	const model = collectSession(records, "share");
	const html = render(model);
	assert.equal(model.archive, undefined);
	assert.doesNotMatch(JSON.stringify(model), /INTERNAL_/);
	assert.doesNotMatch(html, /INTERNAL_|id="toggle-hidden"|data-hidden-message hidden|class="block archive"/);
	for (const visible of ["original-user", "visible-thinking", "visible-path", "visible-output", "visible-answer",
		"visible-notice", "visible-role", "visible-bash", "visible-summary", "visible-branch"]) {
		assert.ok(html.includes(visible), visible);
	}
	const runs = model.blocks.filter(block => block.kind === "run");
	assert.equal(runs.length, 1);
	assert.equal(runs[0].kept, true);
	assert.deepEqual(runs[0].answer, ["visible-answer"]);
	assert.equal(tools(model)[0].nestedCalls, undefined);
});

test("archive retains full ordered JSON and annotates original content, including incomplete nested records", () => {
	const original = structuredClone(records);
	const model = collectSession(records, "archive");
	const html = render(model);
	assert.deepEqual(records, original);
	assert.deepEqual(JSON.parse(model.archive!), original);
	assert.match(html, /id="toggle-hidden"/);
	assert.match(html, /data-hidden-message hidden/);
	assert.match(html, /class="block archive" data-fold="1" data-open="0"/);
	assert.match(html, /INTERNAL_LABEL&lt;\/code&gt;&lt;\/pre&gt;&lt;script&gt;/);
	assert.doesNotMatch(html, /<script>injected/);
	const timeline = html.split('<section class="block archive"')[0];
	assert.ok(timeline.includes(labels.replaced));
	assert.ok(timeline.includes(labels.omitted));
	assert.ok(timeline.includes(labels.incomplete));
	assert.match(timeline, /original-user/);
	assert.doesNotMatch(timeline, /INTERNAL_REPLACEMENT/);
	assert.match(timeline, /INTERNAL_ARGUMENT[\s\S]*durationMs[\s\S]*argumentsBytes[\s\S]*8192[\s\S]*INTERNAL_ERROR[\s\S]*unfinished/);
	assert.deepEqual(model.blocks.filter(b => b.kind === "user").map(b => b.context), ["replaced", "omitted"]);
	assert.deepEqual(model.blocks.filter(b => b.kind === "run").map(b => b.context), ["omitted", undefined]);
	assert.equal(tools(model)[0].context, "omitted");
	assert.deepEqual(tools(model)[0].nestedCalls, nestedCalls);
	assert.equal(model.stats.tools, 1);
	assert.equal(model.stats.tokens, 5);
});

test("tool correlation consumes only earlier matching calls in the active batch", () => {
	const model = collectSession(branch(
		result("a", "before"),
		assistant(call("a"), call("b"), call("a", "write"), call("a")),
		result("b", "second"),
		result("a", "wrong-name", "other"),
		result("a", "write-output", "write"),
		result("a", "first"),
		result("a", "fourth"),
		result("a", "duplicate"),
		assistant(call("a"), call("left")),
		result("a", "next-batch"),
		assistant(text("next")),
		result("left", "late"),
	), "share");
	assert.deepEqual(tools(model).map(item => item.output), ["first", "second", "write-output", "fourth", "next-batch", ""]);
	assert.equal(tools(model).at(-1)?.pending, true);
	assert.equal(model.stats.tools, 6);
	assert.deepEqual(model.blocks.filter(b => b.kind === "unmatched").map(b => b.output), ["before", "wrong-name", "duplicate", "late"]);
	assert.ok(render(model).includes(labels.unmatched));
});

test("a user, compaction or branch boundary ends the result batch; IDs cannot break HTML attributes", () => {
	for (const boundary of [
		{ ...message("user", { content: "boundary" }), id: 'x" onclick="injected()' },
		{ type: "compaction", firstKeptEntryId: "0", summary: "summary", tokensBefore: 2 },
		{ type: "branch_summary", fromId: "0", summary: "summary" },
	]) {
		const model = collectSession(branch(assistant(call("x")), boundary, result("x", "late")), "share");
		assert.equal(tools(model)[0].pending, true);
		assert.equal(model.blocks.at(-1)?.kind, "unmatched");
		assert.doesNotMatch(render(model), /" onclick="injected/);
	}
});
