import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { GitCommit, GitHistoryPage } from "../../../mpep/shared/git/history.ts";
import { MemoryTerminal } from "../../path-links/terminal.ts";

const root = join(tmpdir(), `mpep-find-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = root;
const { initTheme } = await import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { reloadLanguageSettings } = await import("../../../mpep/shared/i18n/index.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");

const up = "\x1b[A";
const down = "\x1b[B";
const earlier = "\x1b[5~";
const esc = "\x1b";
const enter = "\r";

function commit(hash: string, subject: string): GitCommit {
	return { hash: hash.padEnd(40, "0"), subject, date: "2026-03-18", parents: [] };
}

const latest = commit("abc12345", "Fix renderer");
const previous = commit("fabc1234", "FIX parsing");
const initial = [latest, previous, ...Array.from({ length: 8 }, (_, i) => commit(`c${i}`, `change ${i}`))];
const anchor = latest.hash;

interface Request extends PromiseWithResolvers<GitHistoryPage> {
	anchor?: string;
	skip: number;
	limit: number;
	signal: AbortSignal;
}

/** Dispatch keys and mouse events through Pi without an actual repository or process terminal. */
async function browser(t: TestContext, locale = "en", pending = false) {
	process.env.LANGUAGE = locale;
	process.env.LC_ALL = locale;
	reloadLanguageSettings();
	const terminal = new MemoryTerminal(92, 16);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
	const requests: Request[] = [];
	const opened: GitCommit[] = [];
	const files: string[] = [];
	const paint = (_color: string, text: string) => text;
	const theme = { fg: paint, bg: paint, getBgAnsi: () => "" };
	const renders = t.mock.method(tui, "requestRender");
	const onClose = t.mock.fn();
	tui.start();
	const close = showGitPreview({
		tui, root, theme: () => theme, onClose,
		readers: {
			// Ignore cancellation so stale success and failure can be delivered on purpose.
			history: (_root, options) => {
				const request = Promise.withResolvers<GitHistoryPage>();
				assert.ok(options?.signal && options.skip !== undefined && options.limit !== undefined);
				const { anchor, skip, limit, signal } = options;
				requests.push({ ...request, anchor, skip, limit, signal });
				return request.promise;
			},
			workspace: async () => [],
			commit: async (_root, item) => {
				opened.push(item);
				return ["first.txt", "second.txt"].map(path => ({
					path, categories: ["modified"], kind: "text", deleted: false, additions: 1, deletions: 0,
				}));
			},
			diff: async (_root, _source, file) => {
				files.push(file.path);
				return { kind: "binary" };
			},
		},
	});
	t.after(() => {
		close();
		tui.stop();
	});
	if (!pending) requests[0].resolve({ anchor, commits: initial, hasMore: true });
	await setImmediate();

	function screen() {
		tui.renderNow();
		return tui.getScreenLines().map(line => stripTerminalSequences(line));
	}
	function row(label: string) {
		const lines = screen();
		const y = lines.findIndex(line => line.includes(label));
		assert.ok(y >= 0, `Missing ${label}:\n${lines.join("\n")}`);
		return y;
	}
	function click(label: string) {
		const y = row(label);
		const line = screen()[y];
		terminal.click(visibleWidth(line.slice(0, line.indexOf(label))), y);
	}
	function key(...keys: string[]) {
		for (const data of keys) terminal.input!(data);
	}
	return {
		terminal, tui, requests, opened, files,
		screen, row, key, click, close, onClose,
		paints: () => renders.mock.callCount(),
	};
}

test("history search filters locally, selects in list order and opens into continuous review", async t => {
	const ui = await browser(t);
	const original = ui.screen();
	ui.key("/");
	ui.row("Commit title or hash prefix");
	ui.key(enter);
	assert.deepEqual(ui.opened, []);
	ui.key("f", "i", "x");
	ui.row("› abc12345");
	ui.key(up);
	ui.row("› fabc1234");
	ui.key(down);
	ui.row("› abc12345");
	ui.key(esc);
	assert.deepEqual(ui.screen(), original);
	ui.key("/", "ABC123");
	ui.row("› abc12345");
	assert.doesNotMatch(ui.screen().join("\n"), /fabc1234/);
	assert.equal(ui.requests.length, 1);
	ui.key(enter);
	await setImmediate();
	assert.deepEqual(ui.opened, [latest]);
	assert.equal(ui.row("▼ abc12345"), ui.row("╭") + 1);
	ui.click("Modified files");
	const expanded = ui.screen();
	ui.key("/", "renderer", enter);
	assert.deepEqual(ui.screen(), expanded);
	assert.deepEqual(ui.opened, [latest]);
	ui.click("first.txt");
	ui.key("/", "]");
	await setImmediate();
	ui.row("second.txt 2/2");
	assert.deepEqual(ui.files, ["first.txt", "second.txt"]);
	ui.key(esc);
	assert.deepEqual(ui.screen(), expanded);
	ui.key(esc);
	assert.equal(ui.onClose.mock.callCount(), 1);
});

test("only explicit paging extends the checked range; retry keeps the anchor and Enter retains the page", async t => {
	const ui = await browser(t);
	ui.key("/", "older", up, down, enter);
	ui.row("No match in this range");
	ui.row("Latest 10 checked");
	assert.equal(ui.requests.length, 1);
	ui.click("Check 10 earlier");
	ui.key(earlier);
	assert.equal(ui.requests.length, 2);
	ui.row("Loading earlier commits");
	ui.requests[1].reject(new Error("synthetic page failure"));
	await setImmediate();
	ui.row("Retry loading history");
	ui.row("Latest 10 checked");
	ui.key(earlier);
	for (const request of ui.requests.slice(1)) {
		assert.equal(request.skip, 10);
		assert.equal(request.limit, 10);
		assert.equal(request.anchor, anchor);
	}
	const older = commit("eeee", "older match");
	ui.requests[2].resolve({ anchor, commits: [older], hasMore: false });
	await setImmediate();
	ui.row("Beginning of local history");
	ui.row("Latest 11 checked");
	ui.row("› eeee0000");
	ui.key(earlier, enter);
	await setImmediate();
	assert.deepEqual(ui.opened, [older]);
	ui.row("▼ eeee0000");
	ui.key("/", "older");
	ui.row("Latest 11 checked");
	ui.row("› eeee0000");
	assert.equal(ui.requests.length, 3);
});

test("ordinary scrolling and search continue one anchored history without refetching existing pages", async t => {
	const ui = await browser(t);
	const batch = Array.from({ length: 10 }, (_, i) => commit(`e${i}`, `batch ${i}`));
	ui.screen();
	ui.key("\x1b[H");
	assert.equal(ui.requests[1].skip, 10);
	ui.requests[1].resolve({ anchor, commits: batch, hasMore: true });
	await setImmediate();
	ui.key("/", "batch 6");
	ui.row("Latest 20 checked");
	ui.row("› e6000000");
	assert.equal(ui.requests.length, 2);
	ui.key(earlier);
	assert.equal(ui.requests[2].skip, 20);
	assert.equal(ui.requests[2].anchor, anchor);
	const older = Array.from({ length: 10 }, (_, i) => commit(`d${i}`, `earlier ${i}`));
	ui.requests[2].resolve({ anchor, commits: older, hasMore: true });
	await setImmediate();
	ui.key(enter);
	await setImmediate();
	ui.row("▼ e6000000");
	ui.key("\x1b[H");
	assert.equal(ui.requests[3].anchor, anchor);
	assert.equal(ui.requests[3].skip, 30);
	assert.equal(ui.requests[3].limit, 10);
	ui.key(esc);
	assert.ok(ui.requests[3].signal.aborted);
});

test("cancel restores the exact expanded viewport after prepending hits and abandons the next page", async t => {
	const ui = await browser(t);
	ui.key("/", "fix", up, enter);
	await setImmediate();
	ui.click("Modified files");
	ui.key(up);
	const expanded = ui.screen();
	ui.key("/", "fix", up, earlier);
	const batch = Array.from({ length: 10 }, (_, i) => commit(`d${i}`, `fix #${i}`));
	ui.requests[1].resolve({ anchor, commits: batch, hasMore: true });
	await setImmediate();
	ui.row("Latest 20 checked");
	ui.row("› fabc1234");
	ui.key(up);
	ui.row("› d0000000");
	ui.key(earlier, esc);
	assert.equal(ui.requests[2].skip, 20);
	assert.ok(ui.requests[2].signal.aborted);
	assert.deepEqual(ui.screen(), expanded);
	ui.key("/", "fix", earlier);
	assert.equal(ui.requests[3].skip, 10);
	ui.requests[2].resolve({ anchor, commits: [commit("ddee", "late fix")], hasMore: false });
	await setImmediate();
	ui.row("Loading earlier commits");
	ui.row("Latest 10 checked");
	assert.doesNotMatch(ui.screen().join("\n"), /late fix/);
	ui.key(esc);
	assert.deepEqual(ui.screen(), expanded);
});

test("editing, accepting and closing isolate late pages without cancelling the initial list", async t => {
	const ui = await browser(t, "en", true);
	ui.key("/", "fix", earlier, esc, "/", "fix");
	assert.equal(ui.requests.length, 1);
	assert.equal(ui.requests[0].signal.aborted, false);
	ui.requests[0].resolve({ anchor, commits: initial, hasMore: true });
	await setImmediate();
	ui.row("› abc12345");
	ui.key(earlier, " render");
	assert.ok(ui.requests[1].signal.aborted);
	ui.key(earlier);
	ui.requests[1].reject(new Error("obsolete failure"));
	await setImmediate();
	ui.row("Loading earlier commits");
	ui.key(enter);
	assert.ok(ui.requests[2].signal.aborted);
	await setImmediate();
	const list = ui.screen();
	ui.requests[2].resolve({ anchor, commits: [commit("a9", "late")], hasMore: false });
	await setImmediate();
	assert.deepEqual(ui.screen(), list);
	ui.key("/", "fix", earlier);
	ui.close();
	assert.ok(ui.requests[3].signal.aborted);
	const paints = ui.paints();
	ui.requests[3].reject(new Error("closed"));
	await setImmediate();
	assert.equal(ui.paints(), paints);
	assert.equal(ui.tui.hasOverlay(), false);
});

test("Chinese input, editing and narrow screens keep range, selection and panel bounds", async t => {
	const ui = await browser(t, "zh-CN");
	ui.terminal.columns = 30;
	ui.key("/");
	ui.row("提交标题或哈希前缀");
	ui.key("\x1b[200~修复错\x1b[201~", "\x7f");
	ui.row("/ 修复");
	ui.row("此范围内无匹配");
	ui.row("已查最近 10 条");
	ui.click("向前查");
	ui.requests[1].resolve({ anchor, commits: [commit("8888", "修复路径")], hasMore: false });
	await setImmediate();
	ui.row("已到本地历史起点");
	ui.row("修复路径");
	ui.row("已查最近 11 条");
	ui.terminal.columns = 19;
	ui.key("较长的中文关键词".repeat(8));
	assert.ok(ui.screen().every(line => visibleWidth(line) <= ui.terminal.columns));
	ui.row("已查最近 11 条");
	ui.key(esc);
	ui.row("Git 历史");
	assert.equal(ui.requests.length, 2);
});
