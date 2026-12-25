import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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
