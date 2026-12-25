import { t } from "../../shared/i18n/index.ts";
import { tryWriteClaim } from "../../shared/write-claim.ts";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	applyEdits,
	findNodeAtLocation,
	type JSONPath,
	modify,
	type Node,
	type ParseError,
	parseTree,
} from "jsonc-parser";
import { isLocalPricingApi } from "../data.ts";
import { errorCode } from "../storage.ts";
import type { PriceSync } from "./sync.ts";

export const priceFields = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
] as const;
export type Prices = Record<(typeof priceFields)[number], number>;
export interface ModelTarget {
	provider: string;
	model: string;
	/** Set only when every contributing bucket identifies the same direct chat API. */
	chatApi?: string;
}

type ChatRegistry = Pick<ExtensionContext["modelRegistry"], "find" | "getError">;

type ChatModel = NonNullable<ReturnType<ChatRegistry["find"]>>;

// A draft must not retain the configuration, model object or endpoint: all
// three may carry credentials. Snapshot identity even if Pi reuses the object.
interface PriceRevision {
	config: string;
	model: string;
}

function revision(text: string | undefined): string {
	return text === undefined ? "missing" : createHash("sha256").update(text).digest("hex");
}

function modelRevision(model: ChatModel): string {
	return revision(JSON.stringify([
		model.provider, model.id, model.type ?? "chat", model.api, model.baseUrl,
	]));
}

/** Registry.find is Pi's chat-only lookup. Never infer a chat from a models[] id alone. */
function chatModel(registry: ChatRegistry, target: ModelTarget, expected?: PriceRevision): ChatModel {
	if (!isLocalPricingApi(target.chatApi) || !target.provider || !target.model) {
		throw new Error(t("price.ambiguousTarget"));
	}
	let model: ChatModel | undefined;
	try {
		if (!registry.getError()) model = registry.find(target.provider, target.model);
	} catch {
		// A provider error can contain request details. Only expose our own diagnostic.
		throw new Error(t("price.ambiguousTarget"));
	}
	if (!model || model.provider !== target.provider || model.id !== target.model ||
		(model.type ?? "chat") !== "chat" || model.api !== target.chatApi) {
		throw new Error(t("price.ambiguousTarget"));
	}
	if (expected && modelRevision(model) !== expected.model) throw new Error(t("price.targetChanged"));
	return model;
}

export interface PriceDraft {
	prices: Prices;
	tiered: boolean;
	revision: PriceRevision;
}

// Rejections keep the draft editable. A resolved notice is a receipt for a
// completed write, never a request to resubmit the old revision.
export type PriceNotice =
	| "price.savedRefreshFailed"
	| "price.savedUnverified"
	| "price.savedCatalogMismatch"
	| "price.savedSelectionMismatch"
	| "price.savedReleaseFailed";

export interface PriceActions {
	load(target: ModelTarget): Promise<PriceDraft>;
	save(target: ModelTarget, prices: Prices, revision: PriceRevision): Promise<PriceNotice | void>;
}

export function parsePrice(value: string): number | undefined {
	if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))
		return undefined;
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function document(text: string): Node {
	const errors: ParseError[] = [];
	const tree = parseTree(text, errors, { allowTrailingComma: true });
	if (!tree || tree.type !== "object" || errors.length)
		throw new Error(t("price.invalidJson"));
	// Duplicate properties make a path ambiguous between parsers; never edit such a document.
	const visit = (node: Node): void => {
		if (node.type === "object") {
			const names = new Set<string>();
			for (const property of node.children ?? []) {
				const name = String(property.children?.[0].value);
				if (names.has(name))
					throw new Error(t("price.duplicateFields"));
				names.add(name);
			}
		}
		for (const child of node.children ?? []) visit(child);
	};
	visit(tree);
	return tree;
}

function paths(
	tree: Node,
	target: ModelTarget,
): { custom?: JSONPath; override: JSONPath; write: JSONPath } {
	const provider = ["providers", target.provider];
	const models = findNodeAtLocation(tree, [...provider, "models"]);
	if (models && models.type !== "array") throw new Error(t("price.invalidModel"));
	const matches = (models?.children ?? []).flatMap((model, index) => {
		if (findNodeAtLocation(model, ["id"])?.value !== target.model) return [];
		const type = findNodeAtLocation(model, ["type"]);
		if (type?.value === "image" || type?.value === "classifier") return [];
		if (type && type.value !== "chat") throw new Error(t("price.ambiguousTarget"));
		const api = findNodeAtLocation(model, ["api"]) ?? findNodeAtLocation(tree, [...provider, "api"]);
		if (api && api.value !== target.chatApi) throw new Error(t("price.ambiguousTarget"));
		return [index];
	});
	if (matches.length > 1)
		throw new Error(t("price.duplicateModels"));
	const custom = matches.length
		? [...provider, "models", matches[0], "cost"]
		: undefined;
	const override = [...provider, "modelOverrides", target.model, "cost"];
	const write =
		findNodeAtLocation(tree, override.slice(0, -1)) || !custom
			? override
			: custom;
	for (let i = 1; i <= write.length; i++) {
		const node = findNodeAtLocation(tree, write.slice(0, i));
		const expected =
			write[i] === matches[0] && write[i - 1] === "models" ? "array" : "object";
		if (node && node.type !== expected)
			throw new Error(t("price.invalidModel"));
	}
	return { custom, override, write };
}

async function readConfig(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

export async function loadPrices(
	file: string,
	target: ModelTarget,
	registry: ChatRegistry,
): Promise<PriceDraft> {
	return priceDraft(await readConfig(file), target, registry);
}

export function priceDraft(
	original: string | undefined,
	target: ModelTarget,
	registry: ChatRegistry,
): PriceDraft {
	const model = chatModel(registry, target);
	const fallback = model.cost;
	const tree = document((original ?? "{}").replace(/^\uFEFF/, ""));
	const { custom, override } = paths(tree, target);
	const prices = {} as Prices;
	for (const field of priceFields) {
		const value: unknown =
			findNodeAtLocation(tree, [...override, field])?.value ??
			(custom
				? findNodeAtLocation(tree, [...custom, field])?.value
				: undefined) ??
			fallback?.[field] ??
			0;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
			throw new Error(t("price.invalidValue", { field: t(`column.${field}`) }));
		prices[field] = value;
	}
	const tiers =
		findNodeAtLocation(tree, [...override, "tiers"]) ??
		(custom ? findNodeAtLocation(tree, [...custom, "tiers"]) : undefined);
	return {
		prices,
		revision: { config: revision(original), model: modelRevision(model) },
		tiered: tiers
			? Boolean(tiers.children?.length)
			: Boolean(fallback?.tiers?.length),
	};
}

async function writePending(
	file: string,
	data: string,
	mode: number,
): Promise<string> {
	const pending = `${file}.${randomUUID()}.pending`;
	const handle = await open(pending, "wx", mode);
	try {
		await handle.writeFile(data, "utf8");
		await handle.sync();
	} catch (error) {
		await handle.close();
		await rm(pending, { force: true });
		throw error;
	}
	await handle.close();
	return pending;
}

/** Validate the draft against the current catalog and document before staging any write. */
export function updatedPriceDocument(
	original: string | undefined,
	target: ModelTarget,
	prices: Prices,
	registry: ChatRegistry,
	expectedRevision: PriceRevision,
): string {
	chatModel(registry, target, expectedRevision);
	for (const field of priceFields) {
		if (!Number.isFinite(prices[field]) || prices[field] < 0)
			throw new Error(t("price.nonNegative", { field: t(`column.${field}`) }));
	}
	if (revision(original) !== expectedRevision.config) throw new Error(t("price.changed"));
	const bom = original?.startsWith("\uFEFF") ? "\uFEFF" : "";
	let text = (original ?? "{}\n").slice(bom.length);
	const tree = document(text);
	const path = paths(tree, target).write;
	const indent = /^([ \t]+)"/m.exec(text)?.[1];
	for (const field of priceFields) {
		text = applyEdits(
			text,
			modify(text, [...path, field], prices[field], {
				formattingOptions: {
					insertSpaces: !indent?.includes("\t"),
					tabSize: indent?.length ?? 2,
					eol: text.includes("\r\n") ? "\r\n" : "\n",
				},
			}),
		);
	}
	document(text);
	return bom + text;
}

const saveWaitMs = 500;
const maxAttempts = 32;

async function claimPriceWrite(file: string) {
	// The directory scopes the claim. Hash only the leaf so aliases of the
	// parent agree, and the empty marker looks like neither data nor staging.
	const directory = dirname(file);
	const name = basename(file);
	const key = process.platform === "win32" || process.platform === "darwin"
		? name.normalize().toLowerCase()
		: name;
	const stage = `.mpep-price-${createHash("sha256").update(key).digest("hex")}`;
	const deadline = performance.now() + saveWaitMs;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const claim = tryWriteClaim(directory, stage);
		if (claim) return claim;

		// Our failed attempt has already withdrawn. Yield so another save in
		// this event loop can finish its outstanding I/O and release its claim.
		const remaining = deadline - performance.now();
		if (remaining <= 0 || attempt === maxAttempts) break;
		await delay(Math.min(remaining, randomInt(8, 25)));
	}
	throw new Error(t("price.saveFailed"));
}

async function replacePrices(
	file: string,
	original: string | undefined,
	updated: string,
	target: ModelTarget,
	registry: ChatRegistry,
	expectedRevision: PriceRevision,
): Promise<void> {
	const mode = original === undefined ? 0o600 : (await stat(file)).mode & 0o777;
	const pending = await writePending(file, updated, mode);
	let backup: string | undefined;
	try {
		if (original !== undefined)
			backup = await writePending(`${file}.usage-backup`, original, 0o600);
		if ((await readConfig(file)) !== original)
			throw new Error(t("price.changed"));
		chatModel(registry, target, expectedRevision);
		if (backup) {
			await rename(backup, `${file}.usage-backup`);
			// A provider can be replaced while the backup rename is pending.
			chatModel(registry, target, expectedRevision);
		}
		await rename(pending, file);
	} catch (error) {
		// Successful renames consume both temporary names. Do not turn an
		// unnecessary cleanup after publication into a retryable write error.
		await rm(pending, { force: true });
		if (backup) await rm(backup, { force: true });
		throw error;
	}
}

export async function savePrices(
	file: string,
	target: ModelTarget,
	prices: Prices,
	registry: ChatRegistry,
	expectedRevision: PriceRevision,
): Promise<boolean | "releaseFailed"> {
	const prepare = async () => {
		const original = await readConfig(file);
		const updated = updatedPriceDocument(original, target, prices, registry, expectedRevision);
		return updated === original ? undefined : { original, updated };
	};

	// Invalid, stale and unchanged drafts need no directory or write access.
	// Never carry a prepared document across a wait for another writer.
	if (!(await prepare())) return false;
	try {
		file = await realpath(file);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		const directory = dirname(file);
		await mkdir(directory, { recursive: true });
		file = join(await realpath(directory), basename(file));
	}

	const claim = await claimPriceWrite(file);
	let result: boolean | "releaseFailed" = false;
	try {
		const edit = await prepare();
		if (!edit) return false;
		await replacePrices(file, edit.original, edit.updated, target, registry, expectedRevision);
		result = true;
	} finally {
		try {
			claim.release();
		} catch (error) {
			if (!result) throw error;
			result = "releaseFailed";
		}
	}
	return result;
}

type ModelControls = Pick<ExtensionAPI, "setModel" | "getThinkingLevel" | "setThinkingLevel">;

function selectedModel(ctx: ExtensionContext) {
	const model = ctx.model;
	return model && { model, identity: modelRevision(model) };
}

interface LocalEdit {
	target: ModelTarget;
	prices: Prices;
	expected: PriceRevision;
	selection: ReturnType<typeof selectedModel>;
}

// A peer must not acknowledge a stale selection. Locally we can also compare
// the saved rates with the catalog and show a more specific receipt.
class UnverifiedSelection extends Error {}

export async function refreshPrices(
	pi: ModelControls,
	ctx: ExtensionContext,
	edit?: LocalEdit,
): Promise<void> {
	const selected = edit ? edit.selection : selectedModel(ctx);
	const registry = ctx.modelRegistry;
	const result = await registry.refresh({ allowNetwork: false });
	const failed = edit ? result?.errors?.has(edit.target.provider) : result?.errors?.size;
	if (registry.getError() || result?.aborted || failed) {
		throw new Error("Model catalog refresh failed");
	}
	if (!selected) return;
	const { model, identity } = selected;
	if (edit && (model.provider !== edit.target.provider || model.id !== edit.target.model)) return;

	// Preserve the original single refresh, never a later model_select correction.
	// Both the selection and the catalog can change during the asynchronous reload.
	const next = registry.find(model.provider, model.id);
	if (
		ctx.model !== model || modelRevision(model) !== identity ||
		!next?.baseUrl || modelRevision(next) !== identity ||
		!priceFields.every(field => Number.isFinite(next.cost?.[field])) ||
		(edit && identity !== edit.expected.model)
	) {
		throw new UnverifiedSelection();
	}
	if (edit && !priceFields.every(field => next.cost?.[field] === edit.prices[field])) {
		// The refreshed catalog does not reflect this edit. Do not select unexpected rates.
		throw new UnverifiedSelection();
	}
	const cost = JSON.stringify(next.cost);
	if (cost === JSON.stringify(model.cost)) return;

	const thinking = pi.getThinkingLevel();
	if (!(await pi.setModel(next))) throw new Error("Model refresh declined");
	// Pi checks authorization asynchronously. Never restore a setting onto
	// another selection, and never switch back to repair a failed attempt.
	const applied = ctx.model;
	if (applied !== next || modelRevision(applied) !== identity) throw new UnverifiedSelection();
	pi.setThinkingLevel(thinking);
	const latest = registry.find(applied.provider, applied.id);
	if (
		ctx.model !== applied || pi.getThinkingLevel() !== thinking ||
		!latest || modelRevision(latest) !== identity ||
		JSON.stringify(latest.cost) !== cost || JSON.stringify(applied.cost) !== cost
	) {
		throw new UnverifiedSelection();
	}
}

function verifyPrices(
	ctx: ExtensionContext,
	target: ModelTarget,
	prices: Prices,
	expected: PriceRevision,
): PriceNotice | undefined {
	// A successful reload is not evidence that our JSON layer won. Compare
	// just the four edited base rates, not tiers, history or the JSON text.
	const check = (model: ChatModel, mismatch: PriceNotice) => {
		if (!model.baseUrl || modelRevision(model) !== expected.model ||
			!priceFields.every(field => Number.isFinite(model.cost?.[field]))) {
			return "price.savedUnverified";
		}
		return priceFields.every(field => model.cost[field] === prices[field]) ? undefined : mismatch;
	};
	try {
		const model = chatModel(ctx.modelRegistry, target);
		const catalog = check(model, "price.savedCatalogMismatch");
		if (catalog) return catalog;
		const current = ctx.model;
		if (current?.provider === target.provider && current.id === target.model) {
			return check(current, "price.savedSelectionMismatch");
		}
	} catch {
		return "price.savedUnverified";
	}
}

export function priceActions(
	file: string,
	ctx: ExtensionContext,
	sync: Pick<PriceSync, "refreshLocal" | "notifyPeers">,
	pi: ModelControls,
): PriceActions {
	return {
		load: target => loadPrices(file, target, ctx.modelRegistry),
		async save(target, prices, expected) {
			const selection = selectedModel(ctx);
			const saved = await savePrices(file, target, prices, ctx.modelRegistry, expected);
			if (!saved) return;

			// Publication is final. A refresh failure must neither revive the
			// draft nor prevent other windows from refreshing independently.
			try {
				await sync.refreshLocal(() => refreshPrices(pi, ctx, { target, prices, expected, selection }));
			} catch (error) {
				if (error instanceof UnverifiedSelection) {
					return verifyPrices(ctx, target, prices, expected) ?? "price.savedUnverified";
				}
				return "price.savedRefreshFailed";
			} finally {
				sync.notifyPeers(count =>
					ctx.ui.notify(t("usage.peerRefreshFailed", { count }), "warning"),
				);
			}
			return verifyPrices(ctx, target, prices, expected) ??
				(saved === "releaseFailed" ? "price.savedReleaseFailed" : undefined);
		},
	};
}
