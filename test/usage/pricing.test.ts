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
	const { priceDraft, updatedPriceDocument } = await import("../../mpep/usage/pricing/prices.ts");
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

test("pi-messages usage stays reportable without authorizing local prices, even for same-name models", async t => {
	const { target, prices } = await setup(t);
	const { sessionUsageSample } = await import("../../mpep/usage/session-usage.ts");
	const { modelRows } = await import("../../mpep/usage/ui/table.ts");
	const { rowBucket, dateFormatter } = await import("../../mpep/usage/data.ts");
	const bucket = (api: string, sameName: boolean, explicitFalse: boolean) => rowBucket(sessionUsageSample({
		type: "message", timestamp: "2026-01-01T00:00:00Z", id: "reply",
		message: {
			role: "assistant", provider: target.provider, api, model: target.model,
			...(sameName ? { responseModel: target.model } : {}),
			usage: { ...prices, cost: { total: 0.25, ...(explicitFalse ? { totalFromProvider: false } : {}) } },
		},
	})!.row, dateFormatter("UTC"));

	for (const sameName of [false, true]) {
		for (const explicitFalse of [false, true]) {
			const local = bucket(target.chatApi, sameName, explicitFalse);
			assert.deepEqual(modelRows([local], [])[0].target, target);
			const remote = bucket("pi-messages", sameName, explicitFalse);
			const [row] = modelRows([remote], []);
			assert.deepEqual([row.modelKey, row.calls, row.cost, row.tokens], ["p/m", 1, 0.25, 10]);
			assert.equal(remote.kind, "assistant");
			assert.equal(row.target?.chatApi, undefined);
			assert.equal(modelRows([local, remote], [])[0].target?.chatApi, undefined);
		}
	}
	// Older versions may already have stored this incorrect provenance in a ledger.
	const legacy = { ...bucket("pi-messages", false, false), kind: "assistant:chat:pi-messages" };
	assert.equal(modelRows([legacy], [])[0].target?.chatApi, undefined);
});

test("a matching pi-messages registry entry cannot authorize saving or loading a price draft", async t => {
	const { priceDraft, updatedPriceDocument, target, prices, model, registry, translate } = await setup(t);
	const draft = priceDraft("{}", target, registry);
	const remote = { ...target, chatApi: "pi-messages" };
	model.api = remote.chatApi;
	const error = { message: translate("price.ambiguousTarget") };
	assert.throws(() => updatedPriceDocument("{}", remote, prices, registry, draft.revision), error);
	assert.throws(() => priceDraft("{}", remote, registry), error);
});

test("response aliases remain reportable but cannot authorize a price edit, even in mixed rows", async t => {
	const { priceDraft, registry, translate, target, prices } = await setup(t);
	const { sessionUsageSample } = await import("../../mpep/usage/session-usage.ts");
	const { modelRows } = await import("../../mpep/usage/ui/table.ts");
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

test("price cells and completion wait for standalone usage, including failed merges", async t => {
	const { translate, target } = await setup(t);
	const { newLedger, emptyTotals } = await import("../../mpep/usage/data.ts");
	const { UsageJob } = await import("../../mpep/usage/ui/controller.ts");
	const { buildReport } = await import("../../mpep/usage/ui/table.ts");
	type Theme = Parameters<typeof buildReport>[2];
	type Progress = Parameters<typeof buildReport>[0]["state"];
	type ReportView = ReturnType<typeof buildReport>;
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme;
	const local = {
		...emptyTotals(),
		date: "2026-04-01",
		kind: "assistant:chat:" + target.chatApi,
		provider: target.provider,
		model: target.model,
		calls: 1,
		cost: 1,
	};
	const ledger = newLedger("UTC");
	ledger.daily = [local];
	const store = {
		async run(notify?: (progress: Progress) => void) {
			notify?.({ phase: "done", ledger, warnings: [], scanned: 1, removed: 0, swept: false });
			return ledger;
		},
	};

	for (const result of ["mixed", "direct", "failure"]) {
		let partial: ReportView | undefined;
		const job = new UsageJob(store, Promise.resolve(), async () => {
			// The ledger has reported done, but provenance is still provisional.
			partial = buildReport(job, 0, theme, 160);
			if (result === "failure") throw new Error("unavailable");
			return result === "mixed" ? [{ ...local, kind: "session:cache_warm" }] : [];
		});
		await job.promise;
		assert.equal(partial?.status, translate("usage.reading"));
		assert.deepEqual(partial?.models, []);
		const final = buildReport(job, 0, theme, 160);
		if (result === "failure") {
			assert.equal(final.status, translate("usage.statusFailed", { error: "unavailable" }));
			assert.deepEqual(final.models, []);
		} else {
			assert.equal(final.status, translate("usage.phase.done"));
			assert.equal(final.models[0]?.chatApi, result === "mixed" ? undefined : target.chatApi);
			assert.equal(job.state.ledger?.daily.length, result === "mixed" ? 2 : 1);
		}
		assert.deepEqual(ledger.daily, [local]);
	}
});
