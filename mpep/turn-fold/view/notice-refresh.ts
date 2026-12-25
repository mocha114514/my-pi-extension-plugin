import {
	AssistantMessageComponent,
	InteractiveMode,
	type SessionEntry,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, type Component } from "@earendil-works/pi-tui";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import { inheritRetainedRegion } from "../compaction/retained-region.ts";

const methods = {
	cacheWarming: "addCacheWarmingUsage",
	compactionCosts: "addCompactionCostNotice",
	cacheMisses: "addCacheMissNotice",
} as const;
type Kind = keyof typeof methods;
type Notice = { kind: Kind; data: unknown };
export type NoticeHost = Record<(typeof methods)[Kind], (data: unknown) => void> & {
	chatContainer: Container;
	cacheWarmingNotice?: unknown;
	sessionManager: { getEntries(): SessionEntry[] };
	renderSessionItems(items: object[]): void;
};

interface Projection {
	// Children are replaced on a real replay. No transcript keys, wire IDs or
	// text matching are needed to find the insertion points in this one.
	after: Map<Component | undefined, Notice[]>;
	rows: Set<Component>;
}

function remember(projection: Projection, anchor: Component | undefined, notice: Notice): void {
	const list = projection.after.get(anchor);
	if (list) list.push(notice);
	else projection.after.set(anchor, [notice]);
}

/**
 * Pi does not detect cache misses at all while they are hidden. On enabling,
 * use its batch billing pass, including off-branch usage and compaction cuts.
 * The detector keys by exact message identity, not timestamps or tool IDs.
 * Only the local billing projection omits content: Pi must not construct any
 * tool widgets, emit messages, or clear the actual pendingTools during a scan.
 */
function recoverMisses(host: NoticeHost, projection: Projection): void {
	const children = host.chatContainer.children;
	const mounted = new Map<object, Component>();
	for (const [index, row] of children.entries()) {
		if (!(row instanceof AssistantMessageComponent)) continue;
		let last = index;
		while (children[last + 1] instanceof ToolExecutionComponent) last++;
		mounted.set(Reflect.get(row, "lastMessage"), children[last]);
	}

	const anchors = new Map<object, Component>();
	const entries = host.sessionManager.getEntries().map(entry => {
		if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
		const anchor = mounted.get(entry.message);
		if (!anchor) return entry;
		const message = { ...entry.message, content: [] };
		anchors.set(message, anchor);
		return { ...entry, message };
	});

	let current: Component | undefined;
	const detector: NoticeHost = Object.create(host, {
		pendingTools: { value: new Map() },
		chatContainer: { value: new Container() },
		sessionManager: { value: { getEntries: () => entries } },
		ui: { value: { requestRender() {} } },
		addMessageToChat: { value: (message: object) => { current = anchors.get(message); } },
		addCacheMissNotice: { value: (data: unknown) => {
			if (!current) return;
			const calls = projection.after.get(current) ?? [];
			// A later cache warm can share this anchor. The miss comes first.
			calls.unshift({ kind: "cacheMisses", data });
			projection.after.set(current, calls);
		} },
	});
	detector.renderSessionItems([...anchors.keys()]);
}

/**
 * Track only Pi's derived notice calls. Extension notifications, diagnostics,
 * approval controls and tool renderers never enter this projection.
 */
export function installNoticeRefresh() {
	const prototype = InteractiveMode.prototype;
	const kinds = Object.keys(methods) as Kind[];
	const required = [...Object.values(methods), "renderSessionItems"];
	if (required.some(name => typeof Reflect.get(prototype, name) !== "function")) return;

	const painters = new WeakSet<NoticeHost>();
	const transcripts = new WeakMap<Component[], Projection>();
	function projectionFor(children: Component[]): Projection {
		let projection = transcripts.get(children);
		if (!projection) {
			projection = { after: new Map(), rows: new Set() };
			transcripts.set(children, projection);
		}
		return projection;
	}

	const disposers = kinds.map(kind => wrapMethod<NoticeHost, [unknown], void>(
		prototype, methods[kind], function (next, data) {
			if (painters.has(this)) return next(data);
			const children = this.chatContainer.children;
			const projection = projectionFor(children);
			const before = children.length;
			let index = before - 1;
			while (index >= 0 && projection.rows.has(children[index])) index--;
			next(data);
			remember(projection, children[index], { kind, data });
			for (let i = before; i < children.length; i++) projection.rows.add(children[i]);
		},
	));

	function refresh(host: NoticeHost, previous: Record<string, boolean>, current: Record<string, boolean>) {
		if (!kinds.some(kind => previous[kind] !== current[kind])) return;
		const children = host.chatContainer.children;
		const projection = projectionFor(children);
		if (!previous.cacheMisses && current.cacheMisses) {
			// Live misses can follow a transient status instead of the assistant.
			// Replace that projection as a whole, never append a second copy.
			for (const [anchor, calls] of projection.after) {
				const rest = calls.filter(call => call.kind !== "cacheMisses");
				if (rest.length) projection.after.set(anchor, rest);
				else projection.after.delete(anchor);
			}
			recoverMisses(host, projection);
		}

		// Let Pi format, threshold and combine notices in an isolated container.
		// Preserve the actual chat array: placement uses its identity to detect a new session.
		const output = new Container();
		const painter: NoticeHost = Object.create(host, {
			chatContainer: { value: output },
			cacheWarmingNotice: { value: undefined, writable: true },
		});
		painters.add(painter);
		const rows = new Set<Component>();
		function append(anchor?: Component) {
			const calls = projection.after.get(anchor);
			if (!calls) return;
			const start = output.children.length;
			for (const { kind, data } of calls) {
				// Pi checks cacheMisses at the caller, not inside addCacheMissNotice.
				if (current[kind]) painter[methods[kind]](data);
			}
			const added = output.children.slice(start);
			if (anchor) inheritRetainedRegion(anchor, added);
			for (const row of added) rows.add(row);
		}
		append();
		for (const child of children) {
			if (projection.rows.has(child)) continue;
			output.addChild(child);
			append(child);
		}
		projection.rows = rows;
		host.cacheWarmingNotice = painter.cacheWarmingNotice;
		children.length = 0;
		for (const row of output.children) children.push(row);
	}
	return { refresh, dispose: () => disposers.forEach(dispose => dispose()) };
}
