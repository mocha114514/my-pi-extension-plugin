import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { en } from "../../mpep/shared/i18n/locales/en.ts";
import { zhCN } from "../../mpep/shared/i18n/locales/zh-CN.ts";

process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const { default: register } = await import("../../mpep/manager/index.ts");
const { ManagerPanel } = await import("../../mpep/manager/panel.ts");
const { reloadLanguageSettings, t } = await import("../../mpep/shared/i18n/index.ts");

function panel(rows = 10) {
	const changes: Record<string, boolean>[] = [];
	let closed = 0;
	const component = new ManagerPanel({
		items: Array.from({ length: 12 }, (_, index) => ({
			id: `item-${index}`, name: `Plugin-${index}`, desc: "test", enabled: false,
		})),
		tui: { mode: "regular" },
		theme: { fg: (_color, value) => value, bold: value => value },
		rows: () => rows,
		matches: (data, action) => data === action,
		change: update => changes.push(update),
		changeHintMode: () => assert.fail("Plugin actions must not change the hint mode"),
		close: () => closed++,
	});
	const render = () => component.render(70);
	const send = (event: Partial<TuiMouseEvent>) => component.handleMouse({
		type: "click", button: "left", x: 3, y: 1, screenX: 3, screenY: 1,
		width: 70, height: rows, shift: false, alt: false, ctrl: false, ...event,
	});
	return { component, changes, closed: () => closed, render, send };
}

test("clicking Done never takes keyboard focus back from the restored editor", () => {
	const p = panel();
	const y = p.render().findIndex(line => line.includes(t("manager.done")));
	assert.ok(y >= 0);
	assert.equal(p.send({ type: "press", y })?.focus, true);
	assert.notEqual(p.send({ y })?.focus, true);
	assert.equal(p.closed(), 1);
	p.component.handleInput("\n");
	assert.equal(p.closed(), 1);
	assert.deepEqual(p.changes, []);
});

test("wheel scroll keeps confirmation on a visible item in both directions", () => {
	const p = panel(11); // Four visible plugins above the fixed footer.
	p.render();
	p.send({ type: "wheel", wheelDelta: 6 });
	assert.match(p.render().join("\n"), /→ .*Plugin-6/);
	p.component.handleInput("tui.select.confirm");
	p.send({ type: "wheel", wheelDelta: -6 });
	assert.match(p.render().join("\n"), /→ .*Plugin-3/);
	p.component.handleInput(" ");
	assert.deepEqual(p.changes, [{ "item-6": true }, { "item-3": true }]);
});

test("a double-click on a hint choice cannot toggle plugins when the footer collapses", () => {
	const p = panel(20);
	const header = t("manager.shortcutHints", { mode: t("manager.hints.auto") });
	p.send({ y: p.render().findIndex(line => line.includes(header)) });
	const y = p.render().findIndex(line => line.includes(`[✓] ${t("manager.hints.auto")}`));
	assert.ok(y >= 0);
	p.send({ y });
	assert.ok(p.render()[y].includes(t("manager.enableAll")));
	p.send({ y, clickCount: 2 });
	assert.deepEqual(p.changes, []);
});

test("footer actions stay selected only while visible", () => {
	for (const rows of [10, 4]) {
		const p = panel(rows);
		p.render();
		p.component.handleInput("tui.altScreen.bottom");
		p.component.handleInput("j");
		p.render();
		p.send({ type: "wheel", wheelDelta: -100 });
		const view = p.render().join("\n");
		p.component.handleInput("\n");
		if (rows === 10) {
			assert.ok(view.includes(`→ ${t("manager.enableAll")}`));
			assert.equal(Object.keys(p.changes[0]).length, 12);
		} else {
			assert.match(view, /→ .*Plugin-2/);
			assert.deepEqual(p.changes, [{ "item-2": true }]);
		}
	}
});

test("manager list uses subagent translations and both locales support the Pi 1.11 placeholders", async () => {
	let list!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	register({
		on() {},
		registerCommand(_name: string, command: { handler: typeof list }) { list = command.handler; },
	} as unknown as ExtensionAPI);
	for (const [locale, dictionary] of [["en", en], ["zh-CN", zhCN]] as const) {
		process.env.LC_ALL = locale;
		process.env.LANGUAGE = locale;
		reloadLanguageSettings();
		let output = "";
		await list("list", {
			ui: { notify: (value: string) => { output = value; } },
		} as ExtensionCommandContext);
		assert.ok(output.includes(dictionary["plugin.subagent.name"]));
		assert.ok(output.includes(dictionary["plugin.subagent.desc"]));
		assert.ok(t("turnNotify.truncatedWithSeconds", { elapsed: "7.5" }).includes("7.5"));
		for (const key of ["turnNotify.truncated", "subagent.radiusPaygWarning", "price.ambiguousTarget"] as const) {
			assert.ok(t(key).trim());
		}
	}
});
