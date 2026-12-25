import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

for (const locale of ["zh-CN", "en"]) {
	test(`cooking history: use the final length diagnostic in the existing duration slot (${locale})`, async t => {
		const previous = process.env;
		const cwd = join(tmpdir(), `timer-${randomUUID()}`);
		process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd, LC_ALL: locale };
		t.after(() => { process.env = previous; });
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const { assistant } = await import("../shared/compaction-fixture.ts");
		const { createCookedWidget } = await import("../../mpep/cooking-timer/widget.ts");
		const { createTurnNotify } = await import("../../mpep/turn-notify/index.ts");
		const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
		t.mock.timers.enable({ apis: ["Date"], now: 10_000 });

		const manager = SessionManager.inMemory(cwd);
		type WidgetHost = Parameters<typeof createCookedWidget>;
		const tui = { mode: "main", requestRender() {} } as unknown as WidgetHost[0];
		const ctx = {
			sessionManager: manager,
			ui: { theme: { fg: (_color: string, text: string) => text } },
		} as unknown as WidgetHost[1];
		const widget = createCookedWidget(tui, ctx, () => false);
		t.after(() => widget.dispose());
		const label = async () => {
			widget.render(120);
			await Promise.resolve(); // The widget measures the settled transcript in a microtask.
			return widget.render(120).join("").trim();
		};

		const notices: string[] = [];
		const notify = createTurnNotify((_title, body) => notices.push(body));
		manager.appendMessage({ role: "user", content: "prompt", timestamp: Date.now() });
		notify.agentStart();
		const reply = assistant("length");
		reply.content = [{ type: "text", text: "partial" }];
		t.mock.timers.tick(3210);
		manager.appendMessage(reply);
		notify.messageEnd({ message: reply });
		notify.agentSettled();
		assert.deepEqual(notices, [translate("turnNotify.truncatedWithSeconds", { elapsed: "3s" })]);
		assert.equal(await label(), notices[0]);

		// A later final reply replaces the diagnostic without restarting the history clock.
		t.mock.timers.tick(1790);
		manager.appendMessage(assistant("stop"));
		assert.equal(await label(), translate("timer.cooked", { elapsed: "5s" }));

		// Do not create a new duration or viewport anchor for a partial tool call.
		manager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		t.mock.timers.tick(1000);
		const partial = assistant("length");
		partial.content = [{ type: "toolCall", name: "fixture", id: "partial", arguments: {} }];
		manager.appendMessage(partial);
		assert.equal(await label(), "");
	});
}
