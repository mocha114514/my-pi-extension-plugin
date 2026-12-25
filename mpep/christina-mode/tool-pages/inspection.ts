import { constants as bufferLimits } from "node:buffer";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { jsonEscapedContentBytes, serializeChristinaJson, utf8ByteLength } from "../protocol.ts";
import type { PageBinding } from "../worker/navigation/page-transport.ts";
import {
	captureInspection, isId, MAX_RECORDS, TreeInspectionError, verifiedTreeDigest, type VerifiedTree,
} from "../worker/navigation/tree-protocol.ts";
import {
	assembleNodePage, assembleTreePage, buildNodePageData, cursorErrors, DEFAULT_PREVIEW_CHARS, formatTreeToolPage,
	InspectionCursorError, NODE_CONTENT_BYTES, nodeHeader, outlineRevision, renderedNodeRevision, TREE_ROW_BYTES, TREE_TOOL_BYTES,
	type NodePageData, type NodeSlice, type TreeOutlineEntry,
} from "./tree.ts";

type TreeQuery = {
	view: "tree";
	workerId: string;
	name?: string;
	includeTools: boolean;
	offset: number;
	limit: number;
	treeRevision?: string;
};

type NodeQuery = {
	view: "node";
	workerId: string;
	entryId: string;
	offset: number;
	nodeRevision?: string;
};

export type InspectionQuery = TreeQuery | NodeQuery;
export type InspectionResult =
	| (PageBinding & { view: "tree"; text: string; leafId: string | null })
	| { view: "node"; sessionId: string; nodeData: NodePageData };

type Fields = Record<string, unknown>;

function check(valid: unknown): asserts valid {
	if (!valid) throw new TreeInspectionError("Invalid worker inspection page. Read the current tree again.");
}

function record(value: unknown): asserts value is Fields {
	check(value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}

function only(value: Fields, fields: string[]): void {
	check(Object.keys(value).every(key => fields.includes(key)));
}

function position(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function digest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

/** Check before connecting and independently before looking up any history. */
export function checkInspectionQuery(value: unknown): asserts value is InspectionQuery {
	record(value);
	check(isId(value.workerId));
	if (value.view === "tree") {
		only(value, ["view", "workerId", "name", "includeTools", "limit", "offset", "treeRevision"]);
		check(typeof value.includeTools === "boolean" &&
			(value.name === undefined || (typeof value.name === "string" && value.name.length <= 80)));
		if (!position(value.offset) || (value.offset > 0 && value.treeRevision === undefined)) throw new InspectionCursorError("treeCursor");
		if (!position(value.limit) || value.limit < 1 || value.limit > 500) throw new InspectionCursorError("treeLimit");
		if (value.treeRevision !== undefined && !digest(value.treeRevision)) throw new InspectionCursorError("treeRevision");
	} else {
		only(value, ["view", "workerId", "entryId", "offset", "nodeRevision"]);
		check(value.view === "node" && typeof value.entryId === "string" && value.entryId.length > 0 &&
			value.entryId.length <= 512 && value.entryId.trim() === value.entryId);
		if (!position(value.offset) || (value.offset > 0 && value.nodeRevision === undefined)) throw new InspectionCursorError("nodeCursor");
		if (value.nodeRevision !== undefined && !digest(value.nodeRevision)) throw new InspectionCursorError("nodeRevision");
	}
}

/** Also used by retained managers from before page negotiation. Keep the real
 * snapshot object: its authenticated digest is keyed by object identity. */
export function inspectSnapshot(query: InspectionQuery, snapshot: VerifiedTree): InspectionResult {
	const { sessionId, instanceId, leafId } = snapshot;
	if (!instanceId) throw new Error("The tree did not return verified instance provenance. Explicitly recover the worker before navigating.");
	if (query.view === "tree") {
		const { text } = formatTreeToolPage(query.workerId, snapshot, query, query.name);
		return { view: "tree", sessionId, instanceId, leafId, text };
	}
	const nodeData = buildNodePageData(query.workerId, snapshot.tree, query.entryId, query.offset, undefined, query.nodeRevision);
	return { view: "node", sessionId, nodeData };
}

/** The worker uses the same redaction, revision and final byte sizing as v1.
 * Only data leaves the worker, never a tool envelope, hint, or exception. */
export function serveInspection(
	session: ExtensionContext["sessionManager"], binding: PageBinding, query: unknown,
): unknown {
	checkInspectionQuery(query);
	const leafId = session.getLeafId();
	const { view, workerId, offset } = query;
	try {
		if (query.view === "tree") {
			const snapshot = captureInspection({ ...binding, leafId, tree: session.getTree() });
			const { data } = formatTreeToolPage(workerId, snapshot, query, query.name);
			const { limit, includeTools, totalEntries, entries, leafEntry } = data;
			return {
				...binding, view, leafId, digest: verifiedTreeDigest(snapshot),
				offset, limit, includeTools, totalEntries, entries, leafEntry,
			};
		}

		// Pi indexes both entries and current labels. An unrelated attachment
		// must not force a whole-session read just to inspect one node.
		const { entryId } = query;
		const entry = session.getEntry(entryId);
		const tree = entry ? [{ entry, label: session.getLabel(entryId), children: [] }] : [];
		const snapshot = captureInspection({ ...binding, leafId, tree });
		const node = buildNodePageData(workerId, snapshot.tree, entryId, offset, undefined, query.nodeRevision);
		const base = { ...binding, view, entryId, offset, found: node.found };
		if (!node.found) return base;
		const { parentId, type, role, timestamp, label, content, nodeRevision, page } = node;
		return {
			...base, nodeRevision, totalLength: page?.totalLength,
			slice: { entryId, parentId, type, role, timestamp, label, content },
		};
	} catch (error) {
		if (error instanceof InspectionCursorError) return error.reason;
		throw error;
	}
}

function strings(value: unknown): boolean {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** Rows are inert worker data. Allow only the fields the corresponding local
 * renderer can emit, including the minimal oversized-row representation. */
function checkRow(value: unknown, leafId: string | null, total: number, seen: Set<string>): asserts value is TreeOutlineEntry {
	record(value);
	check(isId(value.entryId) && !seen.has(value.entryId) && (value.parentId === null || isId(value.parentId)));
	seen.add(value.entryId);
	check(position(value.branchDepth) && value.branchDepth < total && typeof value.type === "string");
	check(value.isLeaf === (value.entryId === leafId ? true : undefined));
	check(typeof value.preview === "string" && (value.label === undefined || (typeof value.label === "string" && value.label.length <= DEFAULT_PREVIEW_CHARS)));
	// Context edits spell out the target ID; routine metadata uses the
	// entry type itself. Message and summary text is always a short preview.
	if (["message", "compaction", "branch_summary", "custom_message"].includes(value.type)) {
		check(value.preview.length <= DEFAULT_PREVIEW_CHARS);
	}
	const fields = ["entryId", "parentId", "branchDepth", "type", "isLeaf", "label", "preview"];
	if (value.type === "message") {
		fields.push("role");
		check(typeof value.role === "string");
		switch (value.role) {
			case "assistant":
				fields.push("tools", "stopReason");
				check(value.tools === undefined || strings(value.tools));
				check(value.stopReason === undefined || typeof value.stopReason === "string");
				break;
			case "system":
				fields.push("toolChanges");
				check(value.toolChanges === undefined || strings(value.toolChanges));
				break;
			case "toolResult":
				fields.push("toolName", "isError");
				check(value.toolName === undefined || typeof value.toolName === "string");
				check(value.isError === undefined || value.isError === true);
				break;
			case "bashExecution":
				fields.push("command");
				check(value.command === undefined || (typeof value.command === "string" && value.command.length <= 60 &&
					value.preview === `$ ${value.command}`));
		}
	} else if (value.type === "compaction") {
		fields.push("tokensBefore");
		check(value.tokensBefore === undefined || position(value.tokensBefore));
	} else if (value.type === "context_edit") {
		fields.push("targetId", "effect");
		check(value.targetId === undefined || isId(value.targetId));
		check(value.effect === undefined || value.effect === "omit" || value.effect === "replace");
	} else if (value.type === "custom_message") {
		fields.push("customType");
		check(value.customType === undefined || typeof value.customType === "string");
	}
	only(value, fields);
	check(utf8ByteLength(serializeChristinaJson(value)) <= TREE_ROW_BYTES);
}

function reviewTree(query: TreeQuery, binding: PageBinding, page: Fields): InspectionResult {
	only(page, ["sessionId", "instanceId", "view", "leafId", "digest", "offset", "limit", "includeTools", "totalEntries", "entries", "leafEntry"]);
	const { workerId, name, offset, limit, includeTools } = query;
	const { leafId, totalEntries, entries, leafEntry } = page;
	check(page.limit === limit && page.includeTools === includeTools && digest(page.digest));
	const treeRevision = outlineRevision(workerId, includeTools, page.digest);
	if (query.treeRevision !== undefined && query.treeRevision !== treeRevision) throw new InspectionCursorError("treeRevision");
	check(leafId === null || isId(leafId));
	check(position(totalEntries) && totalEntries <= MAX_RECORDS && totalEntries >= offset);
	const available = Math.min(limit, totalEntries - offset);
	check(Array.isArray(entries) && entries.length <= available && (available === 0 || entries.length > 0));
	const seen = new Set<string>();
	for (const row of entries) checkRow(row, leafId, totalEntries, seen);
	if (leafEntry !== undefined) {
		checkRow(leafEntry, leafId, totalEntries, seen);
		check(leafEntry.isLeaf && seen.size <= totalEntries);
	}
	check(leafId === null || seen.has(leafId));
	const { text } = assembleTreePage(workerId, { ...binding, treeRevision }, {
		leafId, beforeRoot: leafId === null, totalEntries, offset, limit, includeTools, entries,
		...(leafEntry ? { leafEntry } : {}), pagination: { hasMore: false },
	}, name, "exact");
	// Even a maximum-sized next row, comma and two wider cursor numbers
	// would fit on an implausibly short page. Never skip those missing rows.
	check(entries.length === available || utf8ByteLength(text) + TREE_ROW_BYTES + 3 > TREE_TOOL_BYTES);
	return { view: "tree", ...binding, leafId, text };
}

function checkSlice(value: unknown, entryId: string): asserts value is NodeSlice {
	record(value);
	only(value, ["entryId", "parentId", "type", "role", "timestamp", "label", "content"]);
	check(value.entryId === entryId && isId(entryId) && (value.parentId === null || isId(value.parentId)));
	check(typeof value.type === "string" && (value.role === undefined || (value.type === "message" && typeof value.role === "string")));
	check(value.timestamp === undefined || typeof value.timestamp === "string");
	check(value.label === undefined || typeof value.label === "string");
	check(typeof value.content === "string");
}

function reviewNode(query: NodeQuery, page: Fields): NodePageData {
	const { workerId, offset, entryId } = query;
	const base = ["sessionId", "instanceId", "view", "entryId", "offset", "found"];
	check(page.entryId === entryId && typeof page.found === "boolean");
	if (!page.found) {
		only(page, base);
		return buildNodePageData(workerId, [], entryId, offset, undefined, query.nodeRevision);
	}
	only(page, [...base, "nodeRevision", "totalLength", "slice"]);
	const { totalLength, nodeRevision, slice } = page;
	checkSlice(slice, entryId);
	check(position(totalLength) && totalLength <= bufferLimits.MAX_STRING_LENGTH && digest(nodeRevision));
	if (query.nodeRevision !== undefined && query.nodeRevision !== nodeRevision) throw new InspectionCursorError("nodeRevision");
	const end = offset + slice.content.length;
	const header = nodeHeader({
		id: entryId, parentId: slice.parentId, type: slice.type, timestamp: slice.timestamp, message: { role: slice.role },
	}, slice.label).join("\n");
	check(totalLength >= header.length && slice.content.startsWith(header.slice(offset, end)));
	if (offset <= header.length && end > header.length) check(slice.content[header.length - offset] === "\n");
	const bytes = jsonEscapedContentBytes(slice.content);
	check(end <= totalLength && bytes <= NODE_CONTENT_BYTES);
	// The next code point costs at most six escaped bytes. A continuation
	// cannot be empty or leave a larger gap under the local byte budget.
	check(end === totalLength || bytes > NODE_CONTENT_BYTES - 6);
	if (offset === 0 && end === totalLength) check(renderedNodeRevision(slice.content) === nodeRevision);
	return assembleNodePage(workerId, slice, nodeRevision, offset, totalLength);
}

/** The channel authenticates bytes, not their meaning. Derive every action,
 * cursor, detail and public envelope here, never from worker control fields. */
export function reviewInspection(query: InspectionQuery, binding: PageBinding, page: unknown): InspectionResult {
	if (page === "busy") throw new TreeInspectionError("Worker is already serving a tree inspection. Try again after it completes.");
	if (page === "refused") throw new TreeInspectionError("Worker tree is malformed or exceeds the inspection budget.");
	if (typeof page === "string" && page.startsWith(query.view) && Object.hasOwn(cursorErrors, page)) {
		throw new InspectionCursorError(page as keyof typeof cursorErrors);
	}
	record(page);
	check(page.view === query.view && page.sessionId === binding.sessionId && page.instanceId === binding.instanceId && page.offset === query.offset);
	if (query.view === "tree") return reviewTree(query, binding, page);
	return { view: "node", sessionId: binding.sessionId, nodeData: reviewNode(query, page) };
}
