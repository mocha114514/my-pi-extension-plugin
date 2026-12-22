import assert from "node:assert/strict";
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
