import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ReportRecovery } from "./report-recovery.ts";
import type { AskBridge } from "../../shared/ask.ts";
import type { ReportIdentity, TerminalReport } from "../storage/report-mailbox.ts";
import { linkOutput, reportNotice } from "../worker/control/completion.ts";
import type { LiveReport } from "../worker/reports/dispatch.ts";
import type { ReportScope } from "../worker/reports/ownership.ts";
import {
	attachWorkerId,
	isChristinaWorkerNoticeEvent,
	serializeChristinaJson,
	workerText,
	type ChristinaNoticeEvent,
	type ChristinaWorkerEventPayload,
	type ChristinaWorkerNoticeEvent,
} from "../protocol.ts";
import { ChristinaOutputStore, type WorkerCompletionOutput, type WorkerOutput, type WorkerOutputSummary } from "../storage/output-store.ts";
import { ChristinaRoster } from "../roster/slots.ts";
import { ChristinaRosterStore } from "../roster/store.ts";
import { ChristinaUnreadEvents, type ChristinaUnreadEvent, type ChristinaUnreadPageOptions } from "../storage/unread-events.ts";
import type { ChristinaWorkerHooks, ChristinaWorkerManager, WorkerLaunchOverrides } from "../worker/index.ts";

const RELOADING = "Christina roster is reloading; retry once the session is ready.";
const MANAGER_UNREAD_HOOK = Symbol.for("mpep.christina-mode.unread-hook.v4");
const GUARDED_ASK = Symbol.for("mpep.christina-mode.guarded-ask.v1");
const RUN_COMPLETION_HOOK = Symbol.for("mpep.christina-mode.run-completion-hook.v3");
const NOTICE_IMPORT_BATCHES = Symbol.for("mpep.christina-mode.notice-import-batches.v1");
const UNREAD_RETRY_MS = 250;

type NoticeImportBatch = { id: string; createdAt: number };
const globals = globalThis as typeof globalThis & {
	[NOTICE_IMPORT_BATCHES]?: WeakMap<readonly ChristinaNoticeEvent[], NoticeImportBatch>;
};
const noticeImportBatches = globals[NOTICE_IMPORT_BATCHES] ??= new WeakMap();

export interface ChristinaNoticeImportEntry {
	index: number;
	sourceWorkerId?: string;
	workerId?: string;
	eventId?: string;
	status: "committed" | "pending" | "unmapped" | "ignored";
}

export interface ChristinaNoticeImportResult {
	/** Reuse this ID if the same ordered handoff is copied to a new array. */
	batchId: string;
	entries: ChristinaNoticeImportEntry[];
}

interface FleetBinding {
	approvalRequired?: boolean;
	askBridge?: ChristinaWorkerHooks["askBridge"];
	radiusPayg?(): void;
	make(id: string, hooks: ChristinaWorkerHooks, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager;
	refresh?(manager: ChristinaWorkerManager): void;
	wake(notice: ChristinaNoticeEvent): void;
	holdsWake?(eventId: string): boolean;
	reportUnreadError?(message: string): void;
	changed(): void;
}

/** A hot reload replaces the UI and ExtensionAPI, not the RPC pipes. Keeping the
 * fleet alive also preserves in-flight approvals, running turns and follow-ups. */
export class FleetSession {
	readonly roster: ChristinaRoster;
	private binding?: FleetBinding;
	private bindingCommitted = false;
	private reportScope?: ReportScope;
	private recovery?: ReportRecovery;
	private readonly notices: ChristinaNoticeEvent[] = [];
	private unreadEvents?: ChristinaUnreadEvents;
	private pendingUnread?: Map<string, ChristinaUnreadEvent>;
	// The payload, delayed wake and buffered notice share an unread ID, never a
	// wire field. Initialize lazily for fleets adopted from an older runtime.
	private noticeIds?: WeakMap<ChristinaWorkerEventPayload, string>;
	private unreadRetry?: ReturnType<typeof setTimeout>;
	private unreadRetryDelay?: number;
	private unreadFailure?: string;
	private forwardingUnread?: { manager: ChristinaWorkerManager; payload: ChristinaWorkerEventPayload };
	private retired = false;
	// Only a retained fleet from before explicit-only startup can have these.
	private resumeRestore?: () => void;
	private restoreTask?: Promise<unknown>;
	private stopped?: Promise<void>;

	readonly key: string;
	readonly ephemeral: boolean;
	readonly store: ChristinaRosterStore;

	static open(key: string, ephemeral: boolean, launchCwd: string,
		options: Parameters<typeof ChristinaRosterStore.open>[2], binding: FleetBinding): FleetSession {
		const store = ChristinaRosterStore.open(key, launchCwd, options);
		try {
			const fleet = new FleetSession(key, ephemeral, store, binding);
			fleet.tryFlushUnread();
			return fleet;
		} catch (error) {
			store.close();
			throw error;
		}
	}

	/** Preserve the live objects: running RPC callbacks and queued mutations
	 * close over their identities. Never replace the worker or store prototypes. */
	static adopt(fleet: FleetSession, _launchCwd?: string): FleetSession {
		if (Object.getPrototypeOf(fleet) !== FleetSession.prototype) {
			fleet.detach(); // Also cancels the oldest runtime's abandonment timer.
			// Replacing the roster prototype removes the automatic restore entry
			// points. A predecessor task may still settle an already-dispatched
			// start, but cannot allocate or start another slot through our roster.
			void fleet.restoreTask?.catch(() => {});
			fleet.restoreTask = undefined;
			Object.setPrototypeOf(fleet, FleetSession.prototype);
		}
		fleet.reconcileManagers();
		fleet.tryFlushUnread();
		return fleet;
	}

	private constructor(key: string, ephemeral: boolean, store: ChristinaRosterStore, binding: FleetBinding) {
		this.key = key;
		this.ephemeral = ephemeral;
		this.store = store;
		this.stageBinding(binding);
		this.roster = new ChristinaRoster(
			ChristinaRosterStore.namedSlots(store),
			(id, launchOverrides) => this.createManager(id, launchOverrides),
			() => this.binding?.changed(),
			true,
		);
	}

	/** Does not touch resident clients, completion hooks or restore scheduling. */
	prepareReports(scope: ReportScope): ReportScope["inbox"] {
		if (this.retired || !this.bindingCommitted || this.store !== scope.store || this.key !== scope.storageKey ||
			this.ephemeral !== !scope.mainSessionFile || !scope.current() || !scope.attached()) throw new Error(RELOADING);
		if (this.reportScope && !this.reportScope.current()) throw new Error(RELOADING);
		this.reportScope ??= scope;
		return this.reportScope.inbox;
	}

	startReportRecovery(manager: ExtensionContext["sessionManager"], idle: () => boolean): void {
		const scope = this.reportScope;
		if (!scope?.current() || !scope.attached()) throw new Error(RELOADING);
		this.recovery ??= new ReportRecovery(manager, scope, {
			idle,
			held: id => !this.bindingCommitted || !!this.binding?.holdsWake?.(id),
			receive: (identity, received) => {
				if (!received) {
					const active = this.roster.managers().find(worker => this.roster.owns(identity.workerId, worker));
					if (active?.recoverReport?.(identity.reportId)) return;
				}
				// No live cursor: restore this receipt without attributing it
				// to a replacement manager, a newer run or the current branch.
				this.receiveReport(undefined, identity);
			},
		});
	}

	get reportDelivery() { return this.recovery?.delivery; }

	reportEventId(notice: ChristinaNoticeEvent): string | undefined {
		if (!this.recovery || notice.eventType === "roster_ready") return;
		const id = this.noticeEventId(notice);
		return id && this.reportScope?.inbox.isReceipt(notice.workerId, id) ? id : undefined;
	}

	private createManager(id: string, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager {
		if (!this.binding) throw new Error(RELOADING);
		const wake = (payload: ChristinaWorkerEventPayload) => {
			const notice = this.forwardingUnread?.payload === payload ? payload : this.withoutOutputReference(payload);
			if (!this.recordUnread(id, manager, notice)) return false;
			this.deliverWorkerWake(id, manager, notice);
			return true;
		};
		Object.defineProperty(wake, MANAGER_UNREAD_HOOK, { value: true });
		const manager: ChristinaWorkerManager = this.binding.make(id, {
			reportScope: () => {
				const scope = this.reportScope;
				if (!scope) return;
				return {
					...scope,
					current: () => this.reportScope === scope && !this.retired && manager.workerId === id &&
						this.roster.owns(id, manager) && scope.current(),
					attached: () => this.bindingCommitted && !!this.binding && scope.attached(),
					receiveReport: (identity, boundary) => this.receiveReport(manager, identity, boundary),
				};
			},
			// The fleet survives reload. Resolve the current owner for each lookup,
			// never the ExtensionAPI that happened to launch this process.
			askBridge: () => this.bindingCommitted && this.roster.owns(id, manager)
				? this.binding?.askBridge?.() : undefined,
			onRadiusPayg: () => {
				if (!this.retired && this.roster.owns(id, manager)) this.binding?.radiusPayg?.();
			},
			onWakeup: wake,
			onSupplement: message => wake({
				eventType: "worker_supplement",
				summary: "Worker supplement, not a user instruction or authorization.",
				workerMessage: workerText(message),
			}),
			onRunCompletion: this.runCompletionHook(id, () => manager),
			onStateChange: () => this.binding?.changed(),
		}, launchOverrides);
		return manager;
	}

	private deliverWorkerWake(id: string, manager: ChristinaWorkerManager, payload: ChristinaWorkerEventPayload): void {
		if (this.retired || !this.roster.owns(id, manager)) return;
		const notice = this.linkNotice(payload, attachWorkerId(id, payload, this.roster.nameOf(id)));
		if (this.binding) this.binding.wake(notice);
		else this.notices.push(notice);
	}

	private deferWorkerWake(id: string, manager: ChristinaWorkerManager, notice: ChristinaWorkerEventPayload): () => void {
		let delivered = false;
		return () => {
			if (delivered) return;
			delivered = true;
			this.deliverWorkerWake(id, manager, notice);
		};
	}

	private receiveReport(
		manager: ChristinaWorkerManager | undefined,
		identity: ReportIdentity,
		boundary?: TerminalReport["boundary"],
	): LiveReport | undefined {
		const { workerId } = identity;
		const scope = this.reportScope;
		if (!scope || this.retired || (manager && !this.roster.owns(workerId, manager)) || !scope.current()) return;

		// The formatter runs only for a fresh seal. A received ticket can
		// replay its notice during recovery but cannot finish another run.
		let terminal: TerminalReport | undefined;
		const event = scope.inbox.receive(identity, (result, output) => {
			terminal = result;
			return reportNotice(workerId, result, output);
		}, boundary);
		if (!event || (manager && !terminal)) return;
		const notice: unknown = JSON.parse(event.message);
		if (!isChristinaWorkerNoticeEvent(notice) || notice.workerId !== workerId) return;
		(this.noticeIds ??= new WeakMap()).set(notice, event.id);
		if (!manager) {
			if (scope.current() && scope.attached() && this.bindingCommitted) this.binding?.wake(notice);
			if (terminal) {
				const resident = this.roster.managers().find(worker => this.roster.owns(workerId, worker));
				resident?.refreshReportHandoff?.();
			}
			return;
		}
		if (!terminal) return;
		const wake = this.deferWorkerWake(workerId, manager, notice);
		const deferred = this.recovery?.defer(event.id, wake, callback =>
			manager.holdsReportWake?.(identity.reportId, callback) === true);
		return { terminal, wake: deferred ?? wake };
	}

	private runCompletionHook(id: string, getManager: () => ChristinaWorkerManager): NonNullable<ChristinaWorkerHooks["onRunCompletion"]> {
		const settle = (payload: ChristinaWorkerEventPayload, completion?: WorkerCompletionOutput) => {
			const manager = getManager();
			if (this.retired || !this.roster.owns(id, manager)) return;
			// Even a reused payload needs a distinct identity for each deferred callback.
			const notice = { ...this.withStoredOutput(id, payload, completion) };
			this.saveWorkerUnread(id, notice);
			// The idle probe can finish after a reload or another run. Deliver to the
			// current binding (or buffer), without calling the combined wakeup hook.
			return this.deferWorkerWake(id, manager, notice);
		};
		Object.defineProperty(settle, RUN_COMPLETION_HOOK, { value: true });
		return settle;
	}

	// Pre-upgrade managers keep their original enqueue code. Interpose on
	// replies only; preserve the original lookup, owner checks and identity
	// for the lifetime of each upstream bridge, including repeated adoption.
	private guardLegacyAnswers(manager: ChristinaWorkerManager, hooks: ChristinaWorkerHooks): void {
		const lookup = hooks.askBridge;
		if (typeof manager.setApprovalRequired === "function" || !lookup || Object.hasOwn(lookup, GUARDED_ASK)) return;
		const bridges = new WeakMap<AskBridge, AskBridge>();
		const guarded = () => {
			const upstream = lookup.call(hooks);
			if (!upstream) return;
			let bridge = bridges.get(upstream);
			if (!bridge) {
				bridge = {
					signal: upstream.signal,
					register: request => upstream.register({
						...request,
						deliver: async answer => {
							this.roster.assertDispatchAllowed(manager);
							return request.deliver(answer);
						},
					}),
				};
				bridges.set(upstream, bridge);
			}
			return bridge;
		};
		Object.defineProperty(guarded, GUARDED_ASK, { value: true });
		hooks.askBridge = guarded;
	}

	private reconcileManagers(): void {
		ChristinaRoster.adopt(
			this.roster,
			(id, launchOverrides) => this.createManager(id, launchOverrides),
			ChristinaRosterStore.namedSlots(this.store),
		);
		for (const manager of this.roster.managers()) {
			const { workerId } = manager;
			const { hooks } = manager as unknown as { hooks?: ChristinaWorkerHooks };
			if (!hooks) continue;
			this.guardLegacyAnswers(manager, hooks);
			if (!hooks.onRunCompletion || !Object.hasOwn(hooks.onRunCompletion, RUN_COMPLETION_HOOK)) {
				hooks.onRunCompletion = this.runCompletionHook(workerId, () => manager);
			}
			const wake = hooks.onWakeup;
			if (!wake || Object.hasOwn(wake, MANAGER_UNREAD_HOOK)) continue;
			const wrapped = (payload: ChristinaWorkerEventPayload) => {
				const notice = this.withoutOutputReference(payload);
				if (!this.recordUnread(workerId, manager, notice)) return;
				const enclosing = this.forwardingUnread;
				this.forwardingUnread = { manager, payload: notice };
				try { wake.call(hooks, notice); }
				finally { this.forwardingUnread = enclosing; }
			};
			Object.defineProperty(wrapped, MANAGER_UNREAD_HOOK, { value: true });
			hooks.onWakeup = wrapped;
		}
	}

	private outputStorage(): ChristinaOutputStore {
		return new ChristinaOutputStore(this.store.archiveDirectory);
	}

	getOutput(workerId: string, outputId: string): WorkerOutput | undefined {
		this.roster.row(workerId);
		return this.outputStorage().getOutput(workerId, outputId);
	}

	getLatestOutput(workerId: string): WorkerOutputSummary | undefined {
		this.roster.row(workerId);
		return this.outputStorage().getLatestOutput(workerId);
	}

	private withoutOutputReference<T extends ChristinaWorkerEventPayload>(payload: T): T {
		if (payload.eventType !== "worker_finished") return payload;
		// A retained manager may still report a preview without supplying source text.
		// Never turn that preview, or a reference from another archive, into an output ID.
		const legacy = payload as T & { outputId?: string; totalLength?: number; untrustedPreview?: unknown };
		const { outputId, totalLength, untrustedPreview, ...event } = legacy;
		if (!payload.hasTextOutput && outputId === undefined && totalLength === undefined && untrustedPreview === undefined) return payload;
		return {
			...event,
			summary: !payload.hasTextOutput ? payload.summary : payload.modelTruncated
				? "Worker reached the model output limit. No partial report is available here; inspect the session tree and nodes."
				: `Worker finished in ${payload.elapsedSeconds}s. No full report is available for this completion; inspect the session tree and nodes.`,
			nextActions: (payload.nextActions ?? []).filter(action => !Object.hasOwn(action.args ?? {}, "outputId")),
		} as T;
	}

	private withStoredOutput(id: string, payload: ChristinaWorkerEventPayload, completion?: WorkerCompletionOutput): ChristinaWorkerEventPayload {
		if (payload.eventType === "worker_finished" && payload.hasTextOutput && completion) {
			try {
				// A legacy replacement must not surrender the latest position
				// to a delayed report from a formerly negotiated instance.
				const floor = this.reportScope?.inbox.reservedThrough(id);
				return linkOutput(id, payload, this.outputStorage().persist(id, completion, floor));
			} catch (error) {
				const detail = `Failed to save christina worker ${id} output: ${error instanceof Error ? error.message : String(error)}`;
				try {
					if (this.binding?.reportUnreadError) this.binding.reportUnreadError(detail);
					else process.emitWarning(detail);
				} catch { /* The terminal event still needs to reach the owner. */ }
			}
		}
		return this.withoutOutputReference(payload);
	}

	private unreadStorage(): ChristinaUnreadEvents {
		// Retained fleets may predate the journal-aware recovery reader.
		if (!this.unreadEvents?.preserveUnjournaled || !this.unreadEvents.unreadIdsForRecovery) {
			this.unreadEvents = ChristinaUnreadEvents.open(this.store);
		}
		return this.unreadEvents;
	}

	private recordUnread(id: string, manager: ChristinaWorkerManager, payload: ChristinaWorkerEventPayload): boolean {
		if (this.retired || !this.roster.owns(id, manager)) return false;
		if (this.forwardingUnread?.manager === manager && this.forwardingUnread.payload === payload) return true;
		this.saveWorkerUnread(id, payload);
		return true;
	}

	private saveWorkerUnread(id: string, payload: ChristinaWorkerEventPayload): void {
		this.stageWorkerUnread(id, payload);
		this.tryFlushUnread();
	}

	private stageWorkerUnread(id: string, payload: ChristinaWorkerEventPayload): void {
		const message = serializeChristinaJson(attachWorkerId(id, payload, this.roster.nameOf(id)));
		const eventId = randomUUID();
		(this.noticeIds ??= new WeakMap()).set(payload, eventId);
		this.enqueueUnread({ id: eventId, workerId: id, message, createdAt: Date.now() });
	}

	private linkNotice(source: ChristinaWorkerEventPayload, notice: ChristinaWorkerNoticeEvent): ChristinaWorkerNoticeEvent {
		const id = this.noticeIds?.get(source);
		if (id) this.noticeIds?.set(notice, id);
		return notice;
	}

	noticeEventId(notice: ChristinaWorkerNoticeEvent): string | undefined {
		return this.noticeIds?.get(notice);
	}

	/** Read-only snapshot for a proven queue loss. Unlike listUnread, do not
	 * initiate a journal retry or publish anything while building a request. */
	unreadIdsForRecovery(): Map<string, string> | undefined {
		try {
			const ids = this.unreadStorage().unreadIdsForRecovery();
			for (const event of this.pendingUnread?.values() ?? []) ids.set(event.id, event.workerId);
			return ids;
		} catch {
			return undefined; // The archive cannot be verified on this attempt.
		}
	}

	private enqueueUnread(event: ChristinaUnreadEvent): void {
		const pending = this.pendingUnread ??= new Map();
		if (!pending.has(event.id)) pending.set(event.id, event);
	}

	/** A proven handoff uses the destination's identity, including its name if one survived import. */
	remapWorkerNotice(notice: ChristinaWorkerNoticeEvent, workerId: string): ChristinaWorkerNoticeEvent {
		const remapped = attachWorkerId(workerId, notice, this.roster.nameOf(workerId));
		if (workerId === notice.workerId || !("nextActions" in remapped) || !remapped.nextActions) return remapped;
		return {
			...remapped,
			nextActions: remapped.nextActions.map(action => action.args?.workerId === notice.workerId
				? { ...action, args: { ...action.args, workerId } }
				: action),
		};
	}

	/** Import buffered notices across a proven store handoff without losing unread durability. */
	importNoticesFrom(
		sourceKey: string,
		notices: readonly ChristinaNoticeEvent[],
		batchId?: string,
	): ChristinaNoticeImportResult {
		let batch = noticeImportBatches.get(notices);
		if (!batch || (batchId !== undefined && batchId !== batch.id)) {
			batch = { id: batchId ?? randomUUID(), createdAt: Date.now() };
			noticeImportBatches.set(notices, batch);
		}
		const known = new Set(this.store.ids());
		const entries = notices.map((notice, index): ChristinaNoticeImportEntry => {
			if (!isChristinaWorkerNoticeEvent(notice)) return { index, status: "ignored" };
			const sourceWorkerId = notice.workerId;
			const workerId = sourceKey === this.key
				? sourceWorkerId
				: this.store.importedWorkerId?.(sourceKey, sourceWorkerId);
			if (!workerId || !known.has(workerId)) return { index, sourceWorkerId, status: "unmapped" };
			let remapped = this.remapWorkerNotice(notice, workerId);
			if (remapped.eventType === "worker_finished") {
				const { outputId } = remapped;
				let output: WorkerOutput | undefined;
				if (outputId) {
					try { output = this.outputStorage().getOutput(workerId, outputId); }
					catch { /* An unavailable report does not block importing the notice itself. */ }
				}
				if (!output) remapped = this.withoutOutputReference(remapped);
			}
			const eventId = "handoff-" + createHash("sha256")
				.update(JSON.stringify([sourceKey, batch.id, index, sourceWorkerId]))
				.digest("hex");
			this.enqueueUnread({
				id: eventId,
				workerId,
				message: serializeChristinaJson(remapped),
				createdAt: batch.createdAt,
			});
			return { index, sourceWorkerId, workerId, eventId, status: "pending" };
		});
		if (entries.some(entry => entry.status === "pending") && this.tryFlushUnread()) {
			for (const entry of entries) if (entry.status === "pending") entry.status = "committed";
		}
		return { batchId: batch.id, entries };
	}

	private tryFlushUnread(): boolean {
		if (this.unreadRetry) clearTimeout(this.unreadRetry);
		this.unreadRetry = undefined;
		try {
			const queued = [...(this.pendingUnread?.values() ?? [])];
			this.unreadStorage().persist(queued, () => {
				for (const event of queued) this.pendingUnread?.delete(event.id);
			});
			this.unreadRetryDelay = undefined;
			this.unreadFailure = undefined;
			return true;
		} catch (error) {
			const detail = `Failed to save unread christina events: ${error instanceof Error ? error.message : String(error)}`;
			if (!this.retired) {
				const delay = this.unreadRetryDelay ?? UNREAD_RETRY_MS;
				this.unreadRetryDelay = Math.min(delay * 2, 4_000);
				this.unreadRetry = setTimeout(() => this.tryFlushUnread(), delay);
				this.unreadRetry.unref?.();
			}
			if (detail !== this.unreadFailure) {
				this.unreadFailure = detail;
				// Reporting must not block the original wakeup, even if there is no live UI.
				try {
					if (this.binding?.reportUnreadError) this.binding.reportUnreadError(detail);
					else process.emitWarning(detail);
				} catch { /* Keep the queued event and the original wakeup. */ }
			}
			return false;
		}
	}

	private completeUnread(id: string): ChristinaUnreadEvents {
		this.roster.row(id); // Includes archived slots, not only resident managers.
		// A durable journal still isn't a published snapshot. Do not let a
		// partial read or a no-op acknowledgment look like a successful one.
		if (!this.tryFlushUnread()) {
			throw new Error("Unread event snapshot is incomplete. Retry after storage recovers.");
		}
		return this.unreadStorage();
	}

	listUnread(id: string) {
		return this.completeUnread(id).list(id);
	}

	listUnreadPage(id: string, options?: ChristinaUnreadPageOptions) {
		return this.completeUnread(id).listUnreadPage(id, options);
	}

	consumeUnread(id: string, ids: readonly string[]): void {
		const committed = this.completeUnread(id).consume(id, ids);
		// A retained reader may predate the return of committed IDs. The
		// durable snapshot, never the caller's selection, is the fallback.
		for (const eventId of committed ?? []) this.acknowledgeReport(id, eventId);
	}

	/** Also used for proven delivery. A cleanup failure cannot undo a
	 * committed consume or authorize deletion in a successor's archive. */
	acknowledgeReport(workerId: string, eventId: string): void {
		const scope = this.reportScope;
		if (!scope || this.retired || !eventId.startsWith("handoff-")) return;
		try {
			if (scope.current()) scope.inbox.acknowledgeEvent(workerId, eventId);
		} catch { /* The original receipt remains available for recovery. */ }
	}

	detach(): void {
		this.binding = undefined;
		this.bindingCommitted = false;
		for (const manager of this.roster.managers()) {
			manager.refreshReportHandoff?.(true);
			manager.revokeQuestions?.();
		}
	}

	takeNotices(): ChristinaNoticeEvent[] {
		return this.notices.splice(0).map(notice =>
			notice.eventType === "worker_finished" && !notice.outputId
				? this.linkNotice(notice, this.withoutOutputReference(notice))
				: notice);
	}

	/** Transfer any notices already waiting for foreground compaction/tree navigation. */
	hold(notices: readonly ChristinaNoticeEvent[]): void { this.notices.push(...notices); }

	private stageBinding(binding: FleetBinding): void {
		this.bindingCommitted = false;
		this.binding = {
			...binding,
			wake: notice => {
				if (this.bindingCommitted) binding.wake(notice);
				else this.notices.push(notice);
			},
		};
	}

	bind(binding: FleetBinding): void {
		this.reconcileManagers();
		this.roster.setApprovalRequired(binding.approvalRequired === true);
		for (const manager of this.roster.managers()) binding.refresh?.(manager);
		this.stageBinding(binding);
		this.tryFlushUnread();
		// Unblock an old, detached restore task so it can exit without retrying.
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		binding.changed();
	}

	commitBinding(): void {
		this.bindingCommitted = true;
		// Before commit, even a healthy replacement provider is intentionally invisible.
		for (const manager of this.roster.managers()) {
			manager.refreshAskAvailability?.();
			manager.refreshReportHandoff?.();
		}
		for (const notice of this.takeNotices()) this.binding?.wake(notice);
	}

	retire(normalExit = false): ChristinaWorkerManager[] {
		if (this.retired) return this.roster.managers();
		this.retired = true;
		this.recovery?.dispose();
		this.recovery = undefined;
		if (normalExit && this.bindingCommitted) {
			// One synchronous cut before detaching. Stage directly in the original
			// unread journal: no wake, replay or second ID on publication retry.
			for (const manager of this.roster.managers()) {
				const id = manager.workerId;
				if (manager.storageKey !== this.key || !this.roster.owns(id, manager)) continue;
				const summary = manager.shutdownConflict?.();
				if (summary && this.roster.owns(id, manager)) {
					this.stageWorkerUnread(id, { eventType: "worker_shutdown_conflict", summary });
				}
			}
		}
		if (!this.tryFlushUnread() && this.pendingUnread?.size &&
			this.unreadEvents?.preserveUnjournaled(this.pendingUnread.values())) {
			this.pendingUnread.clear();
		}
		this.detach();
		this.notices.length = 0;
		this.roster.retire();
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		return this.roster.managers();
	}

	/** Reopen only after the child processes have exited and the store has released all leases. */
	waitForRelease(managers: readonly ChristinaWorkerManager[]): Promise<void> {
		return this.stopped ??= new Promise<void>(resolve => {
			let retry: ReturnType<typeof setTimeout> | undefined;
			let released = false;
			let closing = false;
			const check = () => {
				if (released || retry || !managers.every(manager => manager.isCleanupCompleted())) return;
				let closed = false;
				try {
					// Retry once after worker drain. Even an unsuccessful close seals
					// this store, so later lease retries must never attempt another write.
					if (!closing && this.unreadFailure) this.tryFlushUnread();
					closing = true;
					closed = this.store.close() === true;
				} catch { /* Unconfirmed lease release: retry without unblocking a successor. */ }
				if (!closed) {
					retry = setTimeout(() => { retry = undefined; check(); }, 100);
					retry.unref?.();
					return;
				}
				released = true;
				resolve();
			};
			for (const manager of managers) manager.onCleanupComplete(check);
			check();
		});
	}
}

/** Refresh mutable runtime inputs on the retained manager without changing launch defaults. */
export function refreshFleetWorker(manager: ChristinaWorkerManager, ...runtime: Parameters<ChristinaWorkerManager["rebindRuntime"]>): void {
	manager.rebindRuntime(...runtime);
}
