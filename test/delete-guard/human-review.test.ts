import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import type { DeleteApprovalPanel } from "../../mpep/delete-guard/panel.ts";

// No agent, execution pipeline, terminal, or real preferences. Only the registered
// tool_call listener receives these inert scanner tokens and synthetic arguments.
process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
delete process.env.MPEP_DELETE_GUARD_CHILD;
const { default: register } = await import("../../mpep/delete-guard/index.ts");
const { t } = await import("../../mpep/shared/i18n/index.ts");
const { stripTerminalSequences } = await import("@earendil-works/pi-tui");

const sessionDir = "/fixture/session";
const cwdLine = (path: string) => t("deleteGuard.cwd", { path });
const deny = () => t("deleteGuard.deny");
const approve = () => t("deleteGuard.approve");

type Review = (panel: DeleteApprovalPanel, terminal: { rows: number; columns: number }) => void;
const bounds = new WeakMap<DeleteApprovalPanel, { row: number; col: number; width: number; height: number }>();

async function inspect(
	name: string,
	input: Record<string, unknown>,
	review?: Review,
	source = "builtin",
	parameters?: Record<string, unknown>,
) {
	let hook!: (event: object, ctx: ExtensionContext) => Promise<{ block: boolean } | undefined>;
	register({
		on(type: string, listener: typeof hook) { if (type === "tool_call") hook = listener; },
		getAllTools: () => [{ name, parameters, sourceInfo: { source, path: `${source}:${name}` } }],
	} as unknown as ExtensionAPI);
	let title = "";
	let choice: string | undefined;
	let failure: unknown;
	let prompts = 0;
	const terminal = { rows: 22, columns: 82 };
	const ctx = {
		cwd: sessionDir, mode: review ? "tui" : "rpc", hasUI: true, modelRegistry: {},
		sessionManager: { getSessionId: () => "fixture" },
		ui: {
			async select(text: string) {
				prompts++;
				title = text;
				return deny();
			},
			async custom(factory: (...args: unknown[]) => DeleteApprovalPanel, options: { onHandle(handle: object): void }) {
				prompts++;
				const theme = { fg: (_color: string, s: string) => s, bold: (s: string) => s };
				const keys = { matches: (data: string, action: string) => action === `tui.select.${data}` };
				let closed = false;
				const panel = factory({ terminal, requestRender() {} }, theme, keys, (value: string | undefined) => {
					if (!closed) choice = value;
					closed = true;
				});
				panel.focused = true;
				options.onHandle({
					isFocused: () => panel.focused,
					isHidden: () => false,
					getBounds: () => bounds.get(panel),
				});
				try { review!(panel, terminal); } catch (error) { failure = error; }
				return choice;
			},
		},
	} as unknown as ExtensionContext;
	const result = await hook({ type: "tool_call", toolCallId: "fixture", toolName: name, input }, ctx);
	if (failure) throw failure;
	assert.equal(prompts, 1);
	if (choice !== approve()) assert.equal(result?.block, true);
	return { title, choice, blocked: !!result?.block };
}

function render(panel: DeleteApprovalPanel, width = 80) {
	const lines = panel.render(width).map(stripTerminalSequences);
	bounds.set(panel, { row: 0, col: 1, width, height: lines.length });
	return lines;
}

function mouse(panel: DeleteApprovalPanel, y: number, type: TuiMouseEvent["type"], x = 4) {
	const { width, height } = bounds.get(panel)!;
	panel.handleMouse({
		type, x, y, width, height, screenX: x + 1, screenY: y,
		button: "left", shift: false, alt: false, ctrl: false,
	});
}

const operation = { command: "unlink" };

test("human review uses Pi's execution directory, not extraneous shell arguments", async () => {
	for (const name of ["bash", "powershell"]) {
		for (const key of ["cwd", "workdir", "working_directory"]) {
			const { title } = await inspect(name, { ...operation, [key]: "/fixture/metadata" });
			assert.ok(title.includes(cwdLine(sessionDir)));
			assert.ok(title.includes('"/fixture/metadata"'));
		}
	}
	const custom = await inspect("bash", { ...operation, workdir: "/fixture/custom" }, undefined, "sdk");
	assert.ok(custom.title.includes(cwdLine("/fixture/custom")));
	const blank = await inspect("run_shell", { ...operation, cwd: "  " }, undefined, "sdk");
	assert.ok(blank.title.includes(cwdLine(sessionDir)));
});

test("managed requests report the effective directory without rewriting the supplied arguments", async () => {
	const { decodeDeleteRequest } = await import("../../mpep/shared/delete-approval.ts");

	async function check(
		name: string,
		input: Record<string, unknown>,
		expected: string,
		source = "builtin",
		parameters?: Record<string, unknown>,
	) {
		const original = structuredClone(input);
		const { title } = await inspect(name, input, undefined, source, parameters);
		const request = decodeDeleteRequest(title);
		assert.ok(request);
		assert.equal(request.cwd, expected, name);
		assert.deepEqual(request.arguments, original);
		assert.deepEqual(input, original);
	}

	// Capture the outgoing select title only. No supervisor or tool executor is connected.
	process.env.MPEP_DELETE_GUARD_CHILD = "1";
	try {
		for (const name of ["bash", "powershell"]) {
			await check(name, operation, sessionDir);
			for (const key of ["cwd", "workdir", "working_directory"]) {
				await check(name, { ...operation, [key]: "/fixture/metadata" }, sessionDir);
			}
		}
		await check("bash", { ...operation, workdir: "/fixture/custom" }, "/fixture/custom", "sdk");
		await check("run_shell", { ...operation, cwd: "  " }, sessionDir, "sdk");
		await check("run_shell", {
			...operation, cwd: "/fixture/metadata", workdir: "/fixture/base",
		}, "/fixture/base", "sdk", { properties: { workdir: { type: "string" } } });
	} finally {
		delete process.env.MPEP_DELETE_GUARD_CHILD;
	}
});

test("a declared tool directory takes precedence over incidental metadata in each scope", async () => {
	const input = {
		cwd: "/fixture/metadata", workdir: "/fixture/base",
		commands: [
			{ ...operation, cwd: "/fixture/metadata", working_directory: "/fixture/item" },
			{ ...operation, cwd: "/fixture/metadata", working_directory: "" },
		],
	};
	const parameters = { properties: {
		workdir: { type: "string" },
		commands: { items: { properties: { command: {}, working_directory: {} } } },
	} };
	const { title } = await inspect("run_shell", input, undefined, "sdk", parameters);
	assert.ok(title.includes(cwdLine("/fixture/base")));
	assert.ok(title.includes(`[1] ${cwdLine("/fixture/item")}`));
	assert.ok(title.includes(`[2] ${cwdLine("/fixture/base")}`));
	assert.ok(title.includes(JSON.stringify(input, null, 2)));
});

test("batch review preserves raw per-item arguments, order, inheritance and multiline operations", async () => {
	const batch = {
		workdir: "/fixture/default", timeout: 12,
		commands: [
			{ ...operation, cwd: "/fixture/first", options: { mode: "first-option" } },
			{ script: "first line\nsecond line", working_directory: "/fixture/second", args: ["second-option"] },
			"ordinary text",
			{ cmd: "tail", workdir: "", other: { enabled: false } },
		],
	};
	const { title } = await inspect("run_shell", batch, undefined, "sdk");
	assert.ok(title.includes(cwdLine("/fixture/first")));
	assert.ok(title.includes(cwdLine("/fixture/second")));
	assert.equal(title.split(cwdLine("/fixture/default")).length - 1, 3);
	assert.ok(title.includes("first line\nsecond line"));
	assert.ok(title.includes(JSON.stringify(batch, null, 2)));
	const seen: string[] = [];
	const result = await inspect("run_shell", batch, (panel, terminal) => {
		terminal.rows = 11;
		terminal.columns = 38;
		for (let page = 0; page < 20; page++) {
			const lines = render(panel, 36);
			assert.ok(lines.length <= terminal.rows);
			seen.push(...lines);
			panel.handleInput("pageDown");
		}
		panel.handleInput("pageUp");
		render(panel, 36);
		panel.handleInput("confirm");
	}, "sdk");
	assert.equal(result.choice, deny());
	for (const text of ["first-option", "second-option", "ordinary text", "enabled", "false"]) {
		assert.ok(seen.some(line => line.includes(text)), text);
	}
});

test("metadata, blank rows and hint alone never enable keyboard or mouse approval", async () => {
	for (const rows of [1, 2, 3, 4, 5, 6, 7]) {
		for (const confirm of ["confirm", "\n", "mouse"]) {
			const result = await inspect("bash", operation, (panel, terminal) => {
				terminal.rows = rows;
				const lines = render(panel);
				assert.ok(lines.some(line => line.includes(deny())));
				if (confirm === "mouse") {
					const y = lines.findIndex(line => line.includes(approve()));
					mouse(panel, y, "press");
					mouse(panel, y, "click");
				} else {
					panel.handleInput("j");
					panel.handleInput(confirm);
				}
			});
			assert.notEqual(result.choice, approve(), `${rows} rows, ${JSON.stringify(confirm)}`);
		}
	}
	const hint = await inspect("bash", operation, (panel, terminal) => {
		terminal.rows = 3;
		render(panel);
		panel.handleInput("\x1b[F");
		render(panel);
		panel.handleInput("down");
		panel.handleInput("confirm");
	});
	assert.notEqual(hint.choice, approve());
});

test("empty operation lines are not evidence, and resize does not restart the human deadline", async context => {
	const blank = await inspect("bash", { command: "   \n\nunlink" }, (panel, terminal) => {
		terminal.rows = 3;
		render(panel);
		for (let i = 0; i < 4; i++) panel.handleInput("pageDown");
		const lines = render(panel);
		assert.equal(lines[0].trim(), "");
		assert.ok(!lines.some(line => line.includes(approve())));
		panel.handleInput("confirm");
	});
	assert.equal(blank.choice, deny());

	let now = 100;
	context.mock.method(Date, "now", () => now);
	const late = await inspect("bash", operation, (panel, terminal) => {
		terminal.rows = 2;
		render(panel);
		now += 59_000;
		terminal.rows = 22;
		assert.match(render(panel)[1], /\b1s\b/);
		now += 1000;
		panel.handleInput("down");
		panel.handleInput("confirm");
	});
	assert.equal(late.choice, approve());
	assert.equal(late.blocked, true);
});

test("valid review remains usable: deny in a tiny window, enlarge or page to the operation", async () => {
	for (const mode of ["deny", "enlarge", "page", "mouse"]) {
		const result = await inspect("bash", operation, (panel, terminal) => {
			terminal.rows = mode === "page" ? 3 : 2;
			let lines = render(panel);
			if (mode === "deny") {
				const y = lines.findIndex(line => line.includes(deny()));
				mouse(panel, y, "press");
				mouse(panel, y, "click");
				return;
			}
			if (mode === "page") {
				for (let i = 0; i < 8 && !lines.some(line => line.trim() === operation.command); i++) {
					panel.handleInput("pageDown");
					lines = render(panel);
				}
			} else {
				terminal.rows = 22;
				lines = render(panel);
			}
			assert.ok(lines.some(line => line.replaceAll("│", "").trim() === operation.command));
			if (mode === "mouse") {
				const y = lines.findIndex(line => line.includes(approve()));
				mouse(panel, y, "press");
				render(panel); // Unchanged countdown redraw.
				mouse(panel, y, "release");
				mouse(panel, y, "click");
			} else {
				panel.handleInput("down");
				panel.handleInput("confirm");
			}
		});
		assert.equal(result.choice, mode === "deny" ? deny() : approve(), mode);
		assert.equal(result.blocked, mode === "deny", mode);
	}
});

test("stale selection and mouse hits cannot survive resize, invalidation, scrolling or focus loss", async () => {
	for (const change of ["rows", "columns", "resizeBack", "invalidate", "blur", "noPress", "move", "scroll", "zero", "shift", "hidden"]) {
		const result = await inspect("bash", operation, (panel, terminal) => {
			const y = render(panel).findIndex(line => line.includes(approve()));
			assert.ok(y >= 0);
			if (change !== "noPress") mouse(panel, y, "press");
			switch (change) {
				case "rows": terminal.rows = 2; break;
				case "columns": terminal.columns = 4; break;
				case "resizeBack": terminal.rows = 2; render(panel); terminal.rows = 22; render(panel); break;
				case "invalidate": panel.invalidate(); break;
				case "blur":
					panel.focused = false;
					panel.focused = true;
					render(panel);
					break;
				case "shift": bounds.get(panel)!.row++; break;
				case "hidden": bounds.get(panel)!.height = 0; break;
				case "move": mouse(panel, y, "drag", 5); break;
				case "scroll": panel.handleInput("pageDown"); break;
				case "zero": render(panel, 0); break;
			}
			mouse(panel, y, "click");
		});
		assert.notEqual(result.choice, approve(), change);
	}
	for (const change of ["beforeRender", "shrink", "blur", "invalidate"]) {
		const result = await inspect("bash", operation, (panel, terminal) => {
			if (change !== "beforeRender") render(panel);
			panel.handleInput("down");
			if (change === "shrink") terminal.rows = 2;
			if (change === "blur") panel.focused = false;
			if (change === "invalidate") panel.invalidate();
			panel.handleInput("confirm");
		});
		assert.notEqual(result.choice, approve(), change);
	}
});
