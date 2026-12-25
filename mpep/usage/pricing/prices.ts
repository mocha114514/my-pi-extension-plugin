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
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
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

/** Registry.find is Pi's chat-only lookup. Never infer a chat from a models[] id alone. */
function chatModel(registry: ChatRegistry, target: ModelTarget) {
	if (!isLocalPricingApi(target.chatApi) || !target.provider || !target.model || registry.getError()) {
		throw new Error(t("price.ambiguousTarget"));
	}
	const model = registry.find(target.provider, target.model);
	if (!model || model.provider !== target.provider || model.id !== target.model ||
		(model.type ?? "chat") !== "chat" || model.api !== target.chatApi) {
		throw new Error(t("price.ambiguousTarget"));
	}
	return model;
}

// Keep only a revision, never the contents of a credentials-bearing file, in a draft.
function revision(text: string | undefined): string {
	return text === undefined ? "missing" : createHash("sha256").update(text).digest("hex");
}

export interface PriceDraft {
	prices: Prices;
	tiered: boolean;
	revision: string;
}
export interface PriceActions {
	load(target: ModelTarget): Promise<PriceDraft>;
	save(target: ModelTarget, prices: Prices, revision: string): Promise<void>;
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
	const fallback = chatModel(registry, target).cost;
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
		revision: revision(original),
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
	expectedRevision: string,
): string {
	chatModel(registry, target);
	for (const field of priceFields) {
		if (!Number.isFinite(prices[field]) || prices[field] < 0)
			throw new Error(t("price.nonNegative", { field: t(`column.${field}`) }));
	}
	if (revision(original) !== expectedRevision) throw new Error(t("price.changed"));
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
): Promise<void> {
	const mode = original === undefined ? 0o600 : (await stat(file)).mode & 0o777;
	const pending = await writePending(file, updated, mode);
	let backup: string | undefined;
	try {
		if (original !== undefined)
			backup = await writePending(`${file}.usage-backup`, original, 0o600);
		chatModel(registry, target);
		if ((await readConfig(file)) !== original)
			throw new Error(t("price.changed"));
		if (backup) await rename(backup, `${file}.usage-backup`);
		await rename(pending, file);
	} finally {
		await rm(pending, { force: true });
		if (backup) await rm(backup, { force: true });
	}
}

export async function savePrices(
	file: string,
	target: ModelTarget,
	prices: Prices,
	registry: ChatRegistry,
	expectedRevision: string,
): Promise<boolean> {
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
	try {
		const edit = await prepare();
		if (!edit) return false;
		await replacePrices(file, edit.original, edit.updated, target, registry);
		return true;
	} finally {
		claim.release();
	}
}

export async function refreshPrices(
	pi: Pick<ExtensionAPI, "setModel" | "getThinkingLevel" | "setThinkingLevel">,
	ctx: ExtensionContext,
): Promise<void> {
	await ctx.modelRegistry.refresh({ allowNetwork: false });
	if (ctx.modelRegistry.getError())
		throw new Error(t("price.refreshFailed"));
	const current = ctx.model;
	if (!current) return;
	const next = ctx.modelRegistry.find(current.provider, current.id);
	if (next && JSON.stringify(next.cost) !== JSON.stringify(current.cost)) {
		const thinking = pi.getThinkingLevel();
		if (!(await pi.setModel(next)))
			throw new Error(t("price.modelNotRefreshed"));
		if (ctx.model?.provider === next.provider && ctx.model?.id === next.id)
			pi.setThinkingLevel(thinking);
	}
}
