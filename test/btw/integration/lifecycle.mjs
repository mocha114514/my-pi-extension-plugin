import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";

async function pending(h) {
	h.wire.plan("In flight", "Late reply");
	h.input("Please wait\r");
	await h.shown("In flight");
	const call = h.wire.calls.at(-1);
	assert.equal(call.cancelled(), false);
	return call;
}

function inactive(h) {
	assert.equal(h.btw().handlers.size, 0);
	assert.equal(h.mode.extensionWidgetsAbove.has("mpep-btw-bridge"), false);
	assert.doesNotMatch(h.screen(), /─ btw |\[ Send \]/);
}

/** Exercise the actual command parser, persisted switch and runtime rebuild,
 * not a direct preferences write or another call to the extension factory. */
export async function management(h) {
	const { session, mode, wire, notices } = h;
	const command = async args => {
		await session.prompt(`/m-mng ${args}`);
		return notices.at(-1).message;
	};
	const reload = async () => {
		const old = session.extensionRunner;
		mode.resetExtensionUI();
		await session.reload();
		assert.notEqual(session.extensionRunner, old);
	};
	const listing = await command("list");
	assert.equal(listing.split("\n").filter(line => line.startsWith("[")).length, 25);
	assert.match(listing, /\[✓ enabled\] btw + - Side chat \(BTW\)/);
	const observers = h.overlays();
	const enabled = h.btw();
	h.button("btw");
	await h.shown("Fresh reply");
	const active = await pending(h);
	assert.match(await command("disable btw"), /Side chat \(BTW\).*disabled.*reload/);
	assert.equal(active.cancelled(), false);
	await reload();
	assert.ok(active.cancelled());
	assert.equal(enabled.handlers.size, 0);
	assert.equal(h.overlays(), observers - 1);
	inactive(h);
	assert.match(await command("list"), /\[  disabled\] btw /);
	const count = wire.calls.length;
	wire.plan("Main without BTW");
	await session.prompt("Only the main session");
	await h.shown("Main without BTW");
	assert.doesNotMatch(JSON.stringify(wire.calls.at(-1).body.input), /Fresh question|Fresh reply|Please wait/);
	assert.match(await command("enable btw"), /Side chat \(BTW\).*enabled.*reload/);
	inactive(h);
	await reload();
	assert.equal(h.overlays(), observers);
	assert.equal(h.btw().handlers.get("context_with_system").length, 1);
	h.button("btw");
	await h.shown("No reliable context");
	assert.doesNotMatch(h.screen(), /Fresh reply|In flight/);
	h.input("\x1b");
	wire.plan("After reload");
	await session.prompt("New sample");
	h.button("btw");
	h.click("[ Refresh ]");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, count + 2);
	const quitting = await pending(h);
	assert.match(JSON.stringify(quitting.body.input), /After reload/);
	await h.close();
	assert.ok(quitting.cancelled());
	assert.equal(h.btw().handlers.size, 0);
	assert.equal(h.overlays(), 0);
}

/** Invoke only the installed local UI tools with the current runner context.
 * No real approval, user response, or tool execution by a side model. */
export async function panelsAndTree(h, anchor) {
	const { session, wire, mode } = h;
	const tool = (name, args) => session.getToolDefinition(name).execute(
		`synthetic-${name}`, args, new AbortController().signal, undefined, session.extensionRunner.createContext(),
	);
	await tool("list_write", {
		action: "create", title: "Local checklist", goal: "Synthetic scenario only",
		items: [{ id: "1", title: "Isolated step" }],
	});
	h.button("btw");
	await h.shown("Fresh reply");
	h.input("preserved");
	await tool("ask", { question: "Local question" });
	await h.shown("ask 1");
	assert.doesNotMatch(h.screen(), /Local question/);
	const current = h.focus();
	const keys = [];
	const review = {
		focused: false, render: () => ["Synthetic review"], invalidate() {},
		handleInput: data => keys.push(data),
	};
	const modal = mode.ui.showOverlay(review, { anchor: "center", width: 32 });
	await h.shown("Synthetic review");
	for (const label of ["btw", "ask", "list"]) h.button(label);
	h.click("[ Send ]");
	h.key("\x1b[17~");
	h.input("k");
	assert.equal(h.focus(), review);
	assert.deepEqual(keys, ["\x1b[17~", "k"]);
	modal.hide();
	assert.equal(h.focus(), current);
	h.button("list");
	await h.shown("Isolated step");
	assert.doesNotMatch(h.screen(), /Local question|preserved/);
	h.button("ask");
	await h.shown("Local question");
	assert.doesNotMatch(h.screen(), /Isolated step|preserved/);
	h.button("btw");
	await h.shown("preserved");
	assert.equal(wire.calls.length, 4);
	const active = await pending(h);
	assert.match(JSON.stringify(active.body.input.at(-1)), /preservedPlease wait/);
	assert.equal((await session.navigateTree(anchor)).cancelled, false);
	assert.ok(active.cancelled());
	assert.doesNotMatch(h.screen(), /\[ Send \]/);
	h.button("btw");
	await h.shown("No reliable context");
	assert.doesNotMatch(h.screen(), /preserved|Fresh reply|In flight/);
	h.input("\x1b");
	wire.plan("New branch answer");
	await session.prompt("New branch question");
	h.button("btw");
	h.click("[ Refresh ]");
	await h.shown("Ask a side question");
	const count = wire.calls.length;
	h.settings.setProjectTrusted(false);
	h.input("Not authorized\r");
	await tick();
	assert.equal(wire.calls.length, count);
	assert.doesNotMatch(h.screen(), /\[ Send \]/);
	assert.equal(h.focus(), mode.editor);
	await h.close();
}
