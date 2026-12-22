import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

// Exercise the same JSONC transformation as savePrices, without filesystem writes.
async function setup(t: TestContext) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/usage-prices", randomUUID());
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { priceDraft, updatedPriceDocument } = await import("../../mpep/usage/pricing.ts");
	const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
	const { parse } = await import("jsonc-parser");
	const target = { provider: "p", model: "m", chatApi: "openai-completions" };
	const prices = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
	const model = { provider: "p", id: "m", type: "chat", api: target.chatApi, cost: prices };
	const registry = {
		getError: () => undefined,
		find: () => model,
	} as unknown as Parameters<typeof priceDraft>[2];
	const provider = (text: string) => parse(text.replace(/^\uFEFF/, ""), [], { allowTrailingComma: true }).providers.p;
	return { priceDraft, updatedPriceDocument, target, prices, model, registry, provider, translate };
}

test("same-id chat, classifier and image models are distinct; preserve BOM, comments, tiers and trailing commas", async t => {
	const { priceDraft, updatedPriceDocument, target, prices, registry, provider } = await setup(t);
	const original = `\uFEFF{
		"providers": { "p": {
			"models": [
				{ "type": "image", "id": "m", "cost": {"input": 90} },
				{ "id": "m", "cost": { "input": 7, "tiers": [{"inputTokensAbove": 50}], } },
				{ "type": "classifier", "id": "m", "cost": {"input": 80} },
			],
			// keep me
			"imageModelOverrides": {"m":{"cost":{"input": 70}}},
		}, },
	}`;
	const draft = priceDraft(original, target, registry);
	assert.equal(draft.prices.input, 7);
	assert.equal(draft.tiered, true);
	const result = updatedPriceDocument(original, target, prices, registry, draft.revision);
	assert.ok(result.startsWith("\uFEFF"));
	assert.ok(result.includes("// keep me"));
	assert.match(result, /,\s*\]/u);
	const next = provider(result);
	assert.equal(next.models[0].cost.input, 90);
	assert.deepEqual(next.models[1].cost, { ...prices, tiers: [{ inputTokensAbove: 50 }] });
	assert.equal(next.models[2].cost.input, 80);
	assert.equal(next.imageModelOverrides.m.cost.input, 70);
});

test("a known built-in chat model uses chat overrides, never the only custom non-chat entry", async t => {
	const { priceDraft, updatedPriceDocument, target, prices, registry, provider } = await setup(t);
	const original = '{"providers":{"p":{"models":[{"type":"image","id":"m"}]}}}';
	const draft = priceDraft(original, target, registry);
	const next = provider(updatedPriceDocument(original, target, prices, registry, draft.revision));
	assert.deepEqual(next.models, [{ type: "image", id: "m" }]);
	assert.deepEqual(next.modelOverrides.m.cost, prices);
});

test("duplicate chat targets, duplicate keys, stale drafts and changed registry entries fail closed", async t => {
	const { priceDraft, updatedPriceDocument, target, prices, model, registry, translate } = await setup(t);
	const duplicate = '{"providers":{"p":{"models":[{"type":"chat","id":"m"},{"id":"m"}]}}}';
	assert.throws(() => priceDraft(duplicate, target, registry), { message: translate("price.duplicateModels") });
	assert.throws(() => priceDraft('{"providers":{},"providers":{}}', target, registry), {
		message: translate("price.duplicateFields"),
	});
	const draft = priceDraft("{}", target, registry);
	assert.throws(() => updatedPriceDocument("{}", { ...target, chatApi: undefined }, prices, registry, draft.revision), {
		message: translate("price.ambiguousTarget"),
	});
	assert.throws(() => updatedPriceDocument("{ }", target, prices, registry, draft.revision), {
		message: translate("price.changed"),
	});
	for (const type of ["image", "classifier"]) {
		model.type = type;
		assert.throws(() => updatedPriceDocument("{}", target, prices, registry, draft.revision), {
			message: translate("price.ambiguousTarget"),
		});
	}
	model.type = "chat";
	model.api = "pi-virtual";
	assert.throws(() => priceDraft("{}", target, registry), { message: translate("price.ambiguousTarget") });
});

test("response aliases remain reportable but cannot authorize a price edit, even in mixed rows", async t => {
	const { priceDraft, registry, translate, target, prices } = await setup(t);
	const { sessionUsageSample } = await import("../../mpep/usage/session-usage.ts");
	const { modelRows } = await import("../../mpep/usage/table.ts");
	const { rowBucket, dateFormatter } = await import("../../mpep/usage/data.ts");
	const bucket = (model: string, billed = false) => rowBucket(sessionUsageSample({
		type: "message", timestamp: "2026-01-01T00:00:00Z", id: model,
		message: {
			role: "assistant", provider: "p", api: target.chatApi, model, responseModel: "m",
			usage: { ...prices, cost: { total: 1, totalFromProvider: billed } },
		},
	})!.row, dateFormatter("UTC"));
	const direct = bucket("m");
	const alias = bucket("auto");
	assert.deepEqual(modelRows([direct], [])[0].target, target);
	for (const buckets of [
		[alias], [direct, alias], [alias, direct], [bucket("m", true)],
		[{ ...direct, kind: "assistant" }], [{ ...direct, kind: "session:cache_warm" }],
	]) {
		const [row] = modelRows(buckets, []);
		assert.equal(row.modelKey, "p/m");
		assert.equal(row.calls, buckets.length);
		assert.throws(() => priceDraft("{}", row.target!, registry), { message: translate("price.ambiguousTarget") });
	}
});
