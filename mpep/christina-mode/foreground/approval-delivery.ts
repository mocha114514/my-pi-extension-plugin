import { createHash } from "node:crypto";
import type { ExtensionContext, SessionEntry, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ApprovalDetailsIncompleteError, type WorkerApprovalDetail } from "../worker/approvals/broker.ts";
import type { ChristinaWorkerManager } from "../worker/manager.ts";

export interface ApprovalPage {
	detail: WorkerApprovalDetail;
	offset: number;
	end: number;
}

interface Candidate {
	worker: ChristinaWorkerManager;
	pages: ApprovalPage[];
	text: string;
	details: unknown;
	signal?: AbortSignal;
}

type Manager = ExtensionContext["sessionManager"];
type Result = TurnEndEvent["toolResults"][number];
type CompletedTurn = Pick<TurnEndEvent, "turnIndex" | "outcome" | "toolResults"> &
	Partial<Pick<TurnEndEvent, "message" | "messageEntryId" | "toolResultEntryIds">>;

interface Batch {
	turnIndex: number;
	calls: Map<string, { candidate?: Candidate } | null>;
	owner?: Branch;
}

/** A session manager can change archives in place. Never recover evidence by
 * session ID alone, or by searching for similar messages in a new archive. */
class Branch {
	readonly header: ReturnType<Manager["getHeader"]>;
	readonly file: string | undefined;
	private projectedLeaf?: SessionEntry;
	private projected?: SessionEntry[];

	constructor(readonly manager: Manager) {
		this.header = manager.getHeader();
		this.file = manager.getSessionFile();
	}

	current(manager: Manager | undefined): boolean {
		return !!this.header && manager === this.manager && manager.getHeader() === this.header &&
			manager.getSessionId() === this.header.id && manager.getSessionFile() === this.file;
	}

	leaf(): SessionEntry | undefined {
		const leaf = this.manager.getLeafEntry();
		return leaf && leaf.id === this.manager.getLeafId() && this.manager.getEntry(leaf.id) === leaf ? leaf : undefined;
	}

	/** Pi appends the final message objects before turn_end. Resolve the
	 * actual entries on this turn's path, never a preview, a call ID alone,
	 * or a result elsewhere in the tree. Return newest first. */
	results(event: CompletedTurn): SessionEntry[] | undefined {
		const { messageEntryId, toolResultEntryIds, toolResults } = event;
		if (!messageEntryId || !toolResultEntryIds || toolResultEntryIds.length !== toolResults.length ||
			new Set(toolResultEntryIds).size !== toolResults.length) return;
		const assistant = this.manager.getEntry(messageEntryId);
		if (assistant?.type !== "message" || assistant.message.role !== "assistant" || assistant.message !== event.message) return;
		const path: SessionEntry[] = [];
		let i = toolResults.length - 1;
		let entry = this.leaf();
		const seen = new Set<SessionEntry>();
		while (entry && entry !== assistant) {
			if (seen.has(entry) || entry.type === "context_edit" || entry.type === "compaction") return;
			seen.add(entry);
			if (entry.type === "message") {
				if (i < 0 || entry.id !== toolResultEntryIds[i] || entry.message !== toolResults[i]) return;
				i--;
			}
			path.push(entry);
			entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
		}
		return entry === assistant && i === -1 ? path : undefined;
	}

	/** Only edits and compactions can remove an ancestor's result without
	 * changing its parentage. Share one canonical projection for that leaf.
	 * An edited message is not the original result, even with equal text. */
	visibleResults(leaf: SessionEntry): SessionEntry[] {
		if (this.projectedLeaf !== leaf || !this.projected) {
			this.projected = this.manager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) =>
				sourceEntry.type === "message" && sourceEntry.message.role === "toolResult" &&
				sourceEntry.message.toolName === "christina_approval" &&
				messages.length === 1 && messages[0] === sourceEntry.message ? [sourceEntry] : []);
			this.projectedLeaf = leaf;
		}
		return this.projected;
	}
}

/** One witness per tool result (an inline list can cover multiple requests).
 * Pi owns the objects. Identity prevents copies or reused IDs from proving
 * delivery; the digest detects a later in-place edit without retaining text. */
class Receipt {
	private readonly entry: WeakRef<SessionEntry>;
	private readonly result: WeakRef<Result>;
	private readonly details: WeakRef<object>;
	private readonly callId: string;
	private readonly digest: string;

	constructor(entry: SessionEntry, result: Result, details: object, text: string) {
		this.entry = new WeakRef(entry);
		this.result = new WeakRef(result);
		this.details = new WeakRef(details);
		this.callId = result.toolCallId;
		this.digest = digest(text);
	}

	matches(manager: Manager): boolean {
		const entry = this.entry.deref();
		const result = this.result.deref();
		return entry?.type === "message" && manager.getEntry(entry.id) === entry &&
			!!result && entry.message === result && result.role === "toolResult" &&
			result.toolName === "christina_approval" && result.toolCallId === this.callId &&
			result.isError === false && !!result.details && result.details === this.details.deref() &&
			Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === "text" &&
			digest(result.content[0].text) === this.digest;
	}
}

type Page = { offset: number; end: number; receipt: Receipt };
type Prefix = { page: Page; previous?: Prefix };

function extend(previous: Prefix | undefined, page: Page): Prefix | undefined {
	const through = previous?.page.end ?? 0;
	if (page.offset > through || page.end <= through) return previous;
	return { page, previous: page.offset === 0 ? undefined : previous };
}

function digest(text: string): string {
	return createHash("sha256").update(text, "utf16le").digest("hex");
}

/** One live request. Keep ranges and identity witnesses, not request bodies.
 * Paths share prefixes across sibling branches. On an ordinary append only
 * the new suffix is walked; revisiting a leaf needs no history scan. */
class Reading {
	private readonly pages = new WeakMap<SessionEntry, Page>();
	private readonly paths = new WeakMap<SessionEntry, Prefix | null>();
	private standalone = 0;

	constructor(readonly current: WorkerApprovalDetail["isCurrent"]) {}

	private path(branch: Branch, leaf: SessionEntry): Prefix | undefined {
		let entry: SessionEntry | undefined = leaf;
		let head: Prefix | undefined;
		const visited = new Set<SessionEntry>();
		while (entry) {
			if (visited.has(entry)) throw new Error("Invalid approval ancestry.");
			visited.add(entry);
			const cached = this.paths.get(entry);
			if (cached !== undefined) {
				head = cached ?? undefined;
				break;
			}
			const target = entry.type === "context_edit" ? branch.manager.getEntry(entry.targetId) : undefined;
			if (entry.type === "compaction" || (target && this.pages.has(target))) {
				for (const visible of branch.visibleResults(leaf)) {
					const page = this.pages.get(visible);
					if (page) head = extend(head, page);
				}
				break;
			}
			entry = entry.parentId ? branch.manager.getEntry(entry.parentId) : undefined;
		}
		// Stop at the first known prefix or visibility change. No later page of
		// this request can lie in the walked suffix: record() caches every such
		// entry. Thus the same prefix applies at the cut and on the way back,
		// including a shared compaction ancestor of many different leaves.
		for (const item of visited) this.paths.set(item, head ?? null);
		return head;
	}

	through(branch?: Branch): number {
		if (!branch) return this.standalone;
		const leaf = branch.leaf();
		if (!leaf) return 0;
		let head = this.path(branch, leaf);
		// A later result/boundary hook may have modified a message in place.
		// Check only the entries that actually contributed to this prefix.
		for (let link = head; link; link = link.previous) {
			if (!link.page.receipt.matches(branch.manager)) head = link.previous;
		}
		this.paths.set(leaf, head ?? null);
		return head?.page.end ?? 0;
	}

	record(path: SessionEntry[], index: number, receipt: Receipt | undefined, page: ApprovalPage): void {
		const { offset, end } = page;
		if (!receipt) {
			this.standalone = Math.max(this.standalone, end);
			return;
		}
		const entry = path[index]!;
		const proof = { offset, end, receipt };
		const head = extend(this.paths.get(path[0]!) ?? undefined, proof);
		this.pages.set(entry, proof);
		// An earlier result in this batch might already be cached as the
		// leaf of a sequential tool call. Do not credit its younger siblings.
		for (let i = 0; i <= index; i++) this.paths.set(path[i]!, head ?? null);
	}
}

/** Pi can execute a whole assistant batch sequentially. Returning from execute(),
 * or even tool_execution_end, is not a prior batch. Only the final, successful
 * tool result can credit a page. This proves delivery, never human consent. */
export class ApprovalDeliveries {
	private batch?: Batch;
	private session?: () => Manager | undefined;
	private branch?: Branch;
	private confirmed = new WeakMap<ChristinaWorkerManager, Map<string, Reading>>();

	/** Standalone tool hosts have one linear batch stream. The Pi foreground
	 * binds once, before activation, and never falls back to that stream. */
	bindSession(session: () => Manager | undefined): void {
		this.retire();
		this.session = session;
	}

	private owner(): Branch | undefined {
		if (!this.session) return;
		try {
			const manager = this.session();
			if (this.branch?.current(manager)) return this.branch;
			this.retire();
			if (!manager) return;
			const branch = new Branch(manager);
			if (!branch.current(manager)) return;
			this.branch = branch;
			return branch;
		} catch {
			this.retire(); // A disposed runner can invalidate its context getters.
		}
	}

	start(turnIndex: number): void {
		const owner = this.owner();
		if (this.session && !owner) return;
		this.batch = { turnIndex, calls: new Map(), owner };
	}

	discard(): void {
		this.batch = undefined;
	}

	retire(): void {
		this.discard();
		this.branch = undefined;
		this.confirmed = new WeakMap();
	}

	/** Reserve before the lease can yield. A late executor cannot join another
	 * turn, even if Pi reuses its index and the provider reuses the call ID. */
	reserve(callId: string) {
		const batch = this.batch;
		if (!batch || !callId) return;
		if (batch.calls.has(callId)) {
			batch.calls.set(callId, null);
			return;
		}
		const slot: { candidate?: Candidate } = {};
		batch.calls.set(callId, slot);
		return (candidate: Candidate) => {
			if (this.batch === batch) slot.candidate = candidate;
		};
	}

	read(worker: ChristinaWorkerManager, id: string, signal?: AbortSignal): WorkerApprovalDetail | undefined {
		const detail = worker.readApprovalDetail(id, signal);
		if (!detail) return;
		const owner = this.owner();
		const reading = this.confirmed.get(worker)?.get(id);
		let through = 0;
		try {
			if (reading && (!this.session || owner) && reading.current?.() !== false) {
				through = reading.through(owner);
			}
		} catch { /* Missing evidence must not hide the live request or credit another branch. */ }
		return { ...detail, deliveredThrough: Math.min(through, detail.deliveredThrough) };
	}

	requireComplete(worker: ChristinaWorkerManager, id: string, signal?: AbortSignal): void {
		const detail = this.read(worker, id, signal);
		if (!detail) {
			const delivery = worker.listApprovalDeliveries?.().find(item => item.requestId === id);
			if (delivery?.delivery === "submission_unknown") {
				throw new Error(`Submission of approval request ${id} is unconfirmed; do not resend it.`);
			}
			if (delivery?.delivery === "submitting") {
				throw new Error(`A decision for approval request ${id} is already being submitted.`);
			}
			throw new Error(`Unknown or expired approval request: ${id}`);
		}
		if (detail.deliveredThrough !== detail.text.length) {
			throw new ApprovalDetailsIncompleteError(id, detail.deliveredThrough);
		}
	}

	finish(event: CompletedTurn): void {
		const batch = this.batch;
		this.discard();
		if (!batch?.calls.size || event.turnIndex !== batch.turnIndex || event.outcome !== "completed") return;
		const branch = this.owner();
		if (batch.owner !== branch || (this.session && !branch)) return;
		let path: SessionEntry[] | undefined;
		try { path = branch ? branch.results(event) : []; }
		catch { return; }
		if (!path) return;

		const ids = new Set<string>();
		for (const result of event.toolResults) {
			if (ids.has(result.toolCallId)) batch.calls.set(result.toolCallId, null);
			ids.add(result.toolCallId);
		}
		// Result order, not reservation order, determines the branch prefixes.
		for (const result of event.toolResults) {
			const candidate = batch.calls.get(result.toolCallId)?.candidate;
			if (!candidate || candidate.signal?.aborted) continue;
			if (
				result.role !== "toolResult" || result.toolName !== "christina_approval" ||
				result.isError !== false || result.details !== candidate.details ||
				!result.details || typeof result.details !== "object" ||
				!Array.isArray(result.content) || result.content.length !== 1 ||
				result.content[0]?.type !== "text" || result.content[0].text !== candidate.text
			) continue;

			const index = path.findIndex(entry => entry.type === "message" && entry.message === result);
			if (branch && index < 0) continue;
			const receipt = branch ? new Receipt(path[index]!, result, result.details, candidate.text) : undefined;
			const { worker, pages } = candidate;
			let readings = this.confirmed.get(worker);
			if (!readings) {
				readings = new Map();
				this.confirmed.set(worker, readings);
			}
			if (readings.size >= 32) {
				const pending = new Set(worker.listApprovals().map(item => item.requestId));
				for (const key of readings.keys()) if (!pending.has(key)) readings.delete(key);
			}
			for (const page of pages) {
				const { detail, offset, end } = page;
				const requestId = detail.approval.requestId;
				let reading = readings.get(requestId);
				if (reading?.current?.() === false) reading = undefined;
				if (branch && !detail.isCurrent?.()) continue;
				if (offset > (reading?.through(branch) ?? 0)) continue;
				// The original closure still owns generation, entry and cancellation checks.
				if (!detail.recordDelivery(offset, end)) continue;
				reading ??= new Reading(detail.isCurrent);
				reading.record(path, index, receipt, page);
				readings.set(requestId, reading);
			}
		}
	}
}
