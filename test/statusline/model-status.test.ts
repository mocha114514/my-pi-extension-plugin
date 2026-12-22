import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

// Register the real extension handlers, but never open a TUI or contact a provider.
test("Radius uses only a confirmed pi-messages 2xx for this session and model", async () => {
	const { installRadiusBilling } = await import("../../mpep/statusline/billing.ts");
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const label = installRadiusBilling({
		on(name: string, fn: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, fn);
			return () => handlers.delete(name);
		},
	} as unknown as Parameters<typeof installRadiusBilling>[0]);
	const model = { provider: "radius", api: "pi-messages", id: "one" };
	let sessionId = "a";
	const ctx = { sessionManager: { getSessionId: () => sessionId }, model } as Parameters<typeof label>[0];
	const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
	const response = (status: number, pool?: string) => emit("after_provider_response", {
		status, headers: pool ? { "x-radius-credit-pool": pool } : {},
	});
	const start = (id = model.id) => emit("provider_stream_event", {
		provider: model.provider, api: model.api, model: id, data: { type: "start" },
	});

	response(200, "plan");
	assert.equal(label(ctx), undefined);
	start();
	assert.equal(label(ctx), "(sub)");
	assert.equal(handlers.has("provider_stream_event"), false);
	response(502, "payg");
	assert.equal(label(ctx), "(sub)");
	response(201, "payg");
	start();
	assert.equal(label(ctx), "(payg)");
	model.id = "other";
	emit("model_select");
	assert.equal(label(ctx), undefined);
	model.id = "one";
	model.provider = "other";
	assert.equal(label(ctx), undefined);
	model.provider = "radius";
	assert.equal(label(ctx), "(payg)");
	sessionId = "b";
	assert.equal(label(ctx), undefined);
	sessionId = "a";
	response(200);
	assert.equal(label(ctx), undefined);
	response(200, "plan");
	start("other");
	assert.equal(label(ctx), undefined);
	response(200, "plan");
	emit("before_provider_request");
	start();
	assert.equal(label(ctx), undefined);
	response(200, "plan");
	start();
	model.api = "openai-responses";
	response(200, "payg");
	model.api = "pi-messages";
	assert.equal(label(ctx), undefined);
	response(200, "plan");
	start();
	emit("session_start");
	assert.equal(label(ctx), undefined);
});

test("virtual selections use a matching branch, physical request and recorded thinking level", async t => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/statusline", randomUUID());
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { createModelStatusCache, formatModelStatus } = await import("../../mpep/statusline/model-status.ts");
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const selected = { provider: "router", id: "auto", api: "pi-virtual", reasoning: true, contextWindow: 0 };
	const physical = { provider: "host", id: "real", api: "openai-completions", contextWindow: 1000 };
	const message = {
		role: "assistant", model: physical.id, provider: physical.provider, api: physical.api,
		thinkingLevel: "medium", responseModel: "service-alias", stopReason: "stop",
	};
	const selection = { type: "model_change", provider: selected.provider, modelId: selected.id, id: "a" };
	const reply = { type: "message", id: "b", message };
	const branch = [selection, reply];
	const projection = [{ sourceEntry: reply, messages: [message] }];
	let reads = 0;
	let sessionId = "one";
	const cache = createModelStatusCache();
	const ctx = {
		model: selected,
		modelRegistry: { find: () => physical },
		sessionManager: {
			getSessionId: () => sessionId,
			getLeafEntry: () => branch.at(-1),
			getBranch: () => branch,
			buildSessionProjection: () => ({ entries: projection }),
		},
		getContextUsage: () => {
			reads++;
			return { tokens: null, percent: null, contextWindow: physical.contextWindow };
		},
	} as unknown as Parameters<typeof cache.read>[0];
	const route = cache.read(ctx).route;
	assert.equal(formatModelStatus(ctx.model, "high", true, route, 90), "(router) auto • high → (host) real • medium");
	for (const width of [0, 1, 2, 12, 24]) {
		const text = formatModelStatus(ctx.model, "high", true, route, width);
		assert.ok(visibleWidth(text) <= width);
		assert.doesNotMatch(text, /→/);
	}
	assert.equal(cache.read(ctx).context?.tokens, null);
	assert.equal(reads, 1);
	physical.contextWindow = 2000;
	assert.equal(cache.read(ctx).context?.contextWindow, 2000);
	assert.equal(reads, 2);
	sessionId = "two";
	cache.read(ctx);
	assert.equal(reads, 3);
	branch.push({ ...selection, id: "c" });
	assert.equal(cache.read(ctx).route, undefined);
	branch.pop();
	message.stopReason = "error";
	cache.invalidate();
	assert.equal(cache.read(ctx).route, undefined);
	message.stopReason = "stop";
	projection.length = 0;
	cache.invalidate();
	assert.equal(cache.read(ctx).route, undefined);
	projection.push({ sourceEntry: reply, messages: [message] });
	ctx.model = physical as typeof ctx.model;
	assert.equal(cache.read(ctx).route, undefined);
	assert.equal(formatModelStatus(ctx.model, "high", false, undefined, 40), "real");
});
