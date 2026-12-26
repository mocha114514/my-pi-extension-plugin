import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSigintCleanup } from "../../shared/sigint.ts";
import { ReportInbox } from "../storage/report-handoff.ts";
import { FleetSession } from "./fleet-session.ts";
import { buildWorkerSessionKey } from "../paths.ts";
import type { ChristinaNoticeEvent } from "../protocol.ts";
import { ReloadWatch } from "./reload-watch.ts";
import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit } from "../worker/session/ephemeral-cleanup.ts";
import type { ChristinaWorkerManager } from "../worker/manager.ts";
import { inspectPiRuntime } from "../worker/launch/pi-runtime.ts";
import { watchReportBranch } from "../worker/reports/ownership.ts";

export const LAUNCH_CWD = process.cwd();
const RETIRING_SLOT = Symbol.for("mpep.christina-mode.retiring.v1");
const FOREGROUND_VALIDITY_CHECK_MS = 1_000;

export interface SessionStateFallbackRecord {
	enabled: boolean;
}

export interface ForegroundOwner {
	readonly sessionManager: ExtensionContext["sessionManager"];
	readonly sessionId: string;
	// Optional only for an owner retained from an older extension generation.
	storageKey?: string;
	runtime?: symbol;
	context?: ExtensionContext;
	validityTimer?: ReturnType<typeof setInterval>;
	onInvalidated?: (reason: "pause" | "exit") => void;
	reloadWatch?: ReloadWatch;
	originWatch?: {
		session: WeakRef<AgentSession>;
		runner: WeakRef<AgentSession["extensionRunner"]>;
		branch: NonNullable<ReturnType<typeof watchReportBranch>>;
	};
	activation?: { persistEntry: boolean; key?: string };
}

export interface ParkedFleet {
	key: string;
	notices: ChristinaNoticeEvent[];
	stopped: Promise<void>;
	// The predecessor did not record the manager. For its record only, the
	// storage key is the best available identity.
	sessionManager?: ForegroundOwner["sessionManager"];
	sessionId?: string;
	activation?: ForegroundOwner["activation"];
	noticeBatchId?: string;
}

interface SharedLifecycleState {
	owner?: ForegroundOwner;
	fleet?: FleetSession;
	lateReload?: ParkedFleet;
	otherParkedFleets: Set<ParkedFleet>;
	managerTokens: WeakMap<ForegroundOwner["sessionManager"], { sessionId: string; token: string }>;
	retiring: Set<ChristinaWorkerManager>;
	retiringFleets: Map<string, Promise<void>>;
	retiringForegrounds: Map<Promise<void>, Pick<ForegroundOwner, "sessionManager" | "sessionId" | "storageKey">>;
	preservedEphemeralKeys: Set<string>;
	sessionStateFallback: Map<string, SessionStateFallbackRecord | boolean>;
	preservedPendingToolsBySession: Map<string, Set<string>>;
	activeEphemeralKey: string | undefined;
	exitListener: (() => void) | undefined;
	unregisterSigint: (() => void) | undefined;
}

const globals = globalThis as unknown as Record<symbol, unknown>;

export function getSharedLifecycle(): SharedLifecycleState {
	let state = globals[RETIRING_SLOT] as SharedLifecycleState | undefined;
	if (!state) {
		state = {
			fleet: undefined,
			otherParkedFleets: new Set(),
			managerTokens: new WeakMap(),
			retiring: new Set<ChristinaWorkerManager>(),
			retiringFleets: new Map(),
			retiringForegrounds: new Map(),
			preservedEphemeralKeys: new Set<string>(),
			sessionStateFallback: new Map<string, SessionStateFallbackRecord | boolean>(),
			preservedPendingToolsBySession: new Map<string, Set<string>>(),
			activeEphemeralKey: undefined,
			exitListener: undefined,
			unregisterSigint: undefined,
		};
		globals[RETIRING_SLOT] = state;
	}
	return state;
}

export function getForegroundSessionId(manager: ForegroundOwner["sessionManager"]): string {
	return manager.getSessionId() || `pid-${process.pid}`;
}

/** Compare the archive the owner actually claimed, not the mutable manager's ID alone. */
export function matchesForeground(owner: ForegroundOwner, manager: ForegroundOwner["sessionManager"]): boolean {
	return manager === owner.sessionManager && getForegroundSessionId(manager) === owner.sessionId &&
		(!owner.storageKey || owner.storageKey === foregroundStorageKey(manager));
}

/** Resolve the exact SDK session as in ReportDelivery. The value of isIdle
 * is irrelevant. The synchronous getter is restored before any callback. */
function originSession(ctx: ExtensionContext): AgentSession | undefined {
	function probe(proto: object) {
		const descriptor = Object.getOwnPropertyDescriptor(proto, "isIdle");
		const read = descriptor?.get;
		if (!descriptor?.configurable || !read) return;
		let found: AgentSession | undefined;
		Object.defineProperty(proto, "isIdle", {
			...descriptor,
			get(this: AgentSession) {
				if (this.sessionManager === ctx.sessionManager) found = this;
				return read.call(this);
			},
		});
		try { ctx.isIdle(); }
		finally { Object.defineProperty(proto, "isIdle", descriptor); }
		return found;
	}
	try {
		const session = probe(AgentSession.prototype);
		if (session) return session;
		const cli = inspectPiRuntime().activeCli;
		if (cli?.bundle) return probe(createRequire(cli.file)("./index.js").AgentSession.prototype);
	} catch { /* No origin without an exact runner witness. */ }
}

function captureOriginBranch(owner: ForegroundOwner) {
	if (!owner.context || !owner.runtime) return;
	if (!owner.originWatch) {
		const session = originSession(owner.context);
		if (!session?.extensionRunner || session.sessionManager !== owner.sessionManager) return;
		const branch = watchReportBranch(owner.sessionManager);
		if (!branch) return;
		owner.originWatch = {
			session: new WeakRef(session), runner: new WeakRef(session.extensionRunner), branch,
		};
	}
	const watch = owner.originWatch;
	const sameBranch = watch.branch.pin();
	return () => {
		const session = watch.session.deref();
		return owner.originWatch === watch && !!session && session.sessionManager === owner.sessionManager &&
			!!session.extensionRunner && session.extensionRunner === watch.runner.deref() && sameBranch();
	};
}

/** Bind future launches to the original foreground, not its current UI. */
export function prepareFleetReports(): ReportInbox {
	const state = getSharedLifecycle();
	const { owner, fleet } = state;
	if (!owner || !fleet || !owner.storageKey || owner.storageKey !== fleet.key) throw new Error("Missing report owner.");
	const { storageKey, sessionId: mainSessionId, sessionManager } = owner;
	const mainSessionFile = sessionManager.getSessionFile();
	const { store } = fleet;
	const current = () => {
		if (state.owner !== owner || state.fleet !== fleet || fleet.store !== store || owner.storageKey !== storageKey ||
			owner.sessionId !== mainSessionId || !matchesForeground(owner, sessionManager) ||
			sessionManager.getSessionFile() !== mainSessionFile) return false;
		store.assertOpen();
		return true;
	};
	const attached = () => !!owner.runtime && owner.context?.mode === "tui" && owner.context.hasUI &&
		owner.context.sessionManager === sessionManager;
	if (!current() || !attached()) throw new Error("Inactive report owner.");
	const inbox = new ReportInbox(store, { mainSessionId, storageKey });
	return fleet.prepareReports({
		store, inbox, mainSessionId, mainSessionFile, storageKey, current, attached,
		captureOriginBranch: () => captureOriginBranch(owner),
	});
}

function ephemeralToken(manager: ForegroundOwner["sessionManager"], sessionId: string): string | undefined {
	const retained = getSharedLifecycle().managerTokens.get(manager);
	return retained?.sessionId === sessionId ? retained.token : undefined;
}

export function foregroundStorageKey(manager: ForegroundOwner["sessionManager"]): string {
	const sessionId = getForegroundSessionId(manager);
	const file = manager.getSessionFile?.();
	return buildWorkerSessionKey(sessionId, file, file ? undefined : ephemeralToken(manager, sessionId));
}

function foregroundInvalidation(owner: ForegroundOwner, ctx: ExtensionContext): "pause" | "exit" | undefined {
	try {
		if (!matchesForeground(owner, ctx.sessionManager)) return "exit";
		if (ctx.mode !== "tui" || !ctx.hasUI) return "pause";
	} catch (error) {
		// SDK dispose() invalidates the context without firing session_shutdown.
		if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return "exit";
	}
}

function reapObsoleteForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner || !owner.runtime || !owner.context) return;
	const reason = foregroundInvalidation(owner, owner.context);
	if (!reason) return;
	owner.onInvalidated?.(reason);
	if (state.owner === owner) {
		if (state.fleet) {
			if (reason === "pause") void parkFleet(state.fleet, owner);
			else void retireFleet(state.fleet, false, false, owner);
		}
		releaseForeground(owner);
	}
}

export function watchPausedForeground(owner: ForegroundOwner, ctx: ExtensionContext, onExit: () => void): () => void {
	const timer = setInterval(() => {
		if (foregroundInvalidation(owner, ctx) !== "exit") return;
		clearInterval(timer);
		onExit();
	}, FOREGROUND_VALIDITY_CHECK_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

function observeForeground(owner: ForegroundOwner, ctx: ExtensionContext): void {
	owner.context = ctx;
	if (owner.validityTimer) return;
	owner.validityTimer = setInterval(() => reapObsoleteForeground(owner), FOREGROUND_VALIDITY_CHECK_MS);
	owner.validityTimer.unref?.();
}

function clearForegroundObservation(owner: ForegroundOwner): void {
	clearInterval(owner.validityTimer);
	owner.validityTimer = undefined;
	owner.context = undefined;
	owner.onInvalidated = undefined;
}

export function claimForeground(ctx: ExtensionContext, runtime: symbol, reload: boolean): ForegroundOwner | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;
	const state = getSharedLifecycle();
	const sessionManager = ctx.sessionManager;
	const sessionId = getForegroundSessionId(sessionManager);
	state.owner?.reloadWatch?.expireIfDue?.();
	if (state.owner) reapObsoleteForeground(state.owner);
	let owner = state.owner;
	const file = sessionManager.getSessionFile?.();
	const token = file ? undefined : ephemeralToken(sessionManager, sessionId);
	const currentKey = buildWorkerSessionKey(sessionId, file, token);
	if (owner && !matchesForeground(owner, sessionManager)) {
		if (owner.runtime || owner.sessionManager !== sessionManager) return undefined;
		// The same manager changed archives during reload. Release the old
		// ownership, but leave its handoff available for a proven store import.
		if (state.fleet) void parkFleet(state.fleet, owner);
		releaseForeground(owner);
		owner = undefined;
	}
	if (owner) {
		if (owner.runtime !== runtime && (!reload || owner.runtime !== undefined)) return undefined;
		// Only the original session's explicit hot handoff can renew a runner.
		// Merely sharing its manager, header or path is not a handoff.
		const watch = owner.originWatch;
		if (watch) {
			const session = originSession(ctx);
			if (!session?.extensionRunner || session !== watch.session.deref() ||
				(session.extensionRunner !== watch.runner.deref() && (owner.runtime || !reload))) {
				watch.branch.dispose();
				owner.originWatch = undefined;
			} else watch.runner = new WeakRef(session.extensionRunner);
		}
		owner.runtime = runtime;
		observeForeground(owner, ctx);
		return owner;
	}

	const claimed: ForegroundOwner = { sessionManager, sessionId, runtime, storageKey: currentKey };
	const parked = pendingFleetHandoff(currentKey, claimed);
	if (parked?.sessionManager === sessionManager) {
		// Both manager and exact key are required to revive an uncommitted toggle.
		if (parked.activation && (!parked.activation.key || parked.activation.key === currentKey)) claimed.activation = parked.activation;
	}
	if (!file) {
		const generation = token ?? randomUUID().slice(0, 8);
		state.managerTokens.set(sessionManager, { sessionId, token: generation });
		claimed.storageKey = buildWorkerSessionKey(sessionId, undefined, generation);
	}
	state.owner = claimed;
	observeForeground(claimed, ctx);
	return claimed;
}

export function releaseForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner) return;
	owner.runtime = undefined;
	owner.originWatch?.branch.dispose();
	owner.originWatch = undefined;
	clearForegroundObservation(owner);
	owner.reloadWatch?.finish();
	owner.reloadWatch = undefined;
	state.owner = undefined;
}

export function suspendForeground(owner: ForegroundOwner): void {
	owner.runtime = undefined;
	clearForegroundObservation(owner);
	owner.reloadWatch?.finish();
	owner.reloadWatch = new ReloadWatch(() => {
		const shared = getSharedLifecycle();
		if (shared.owner !== owner || owner.runtime !== undefined) return;
		const fleet = shared.fleet;
		// Release the obsolete manager identity even when a disabled/parked
		// runtime had no live fleet, or when async teardown cannot finish.
		releaseForeground(owner);
		const parked = owner.storageKey ? pendingFleetHandoff(owner.storageKey, owner) : undefined;
		if (fleet) void parkFleet(fleet, owner);
		else if (owner.activation && parked && parked.key === owner.activation.key) {
			parked.activation = owner.activation;
		}
	});
}

function parkedFleets(): ParkedFleet[] {
	const { lateReload, otherParkedFleets } = getSharedLifecycle();
	return lateReload ? [lateReload, ...otherParkedFleets] : [...otherParkedFleets];
}

export function forgetHandoff(parked: ParkedFleet): void {
	const state = getSharedLifecycle();
	if (state.lateReload === parked) state.lateReload = undefined;
	state.otherParkedFleets.delete(parked);
}

export function clearParkedFleets(): void {
	const state = getSharedLifecycle();
	state.lateReload = undefined;
	state.otherParkedFleets.clear();
}

export function pendingFleetHandoff(key: string, owner: ForegroundOwner): ParkedFleet | undefined {
	return departingHandoffs(owner, new Set([key]))[0];
}

export function parkedForeground(manager: ForegroundOwner["sessionManager"]): ForegroundOwner | undefined {
	const storageKey = foregroundStorageKey(manager);
	const owner = { sessionManager: manager, sessionId: getForegroundSessionId(manager), storageKey };
	const parked = pendingFleetHandoff(storageKey, owner);
	if (parked?.sessionManager === manager) return { ...owner, activation: parked.activation };
}

export function departingHandoffs(owner: ForegroundOwner, keys: ReadonlySet<string>): ParkedFleet[] {
	return parkedFleets().filter(parked => keys.has(parked.key) && (parked.sessionManager
		? parked.sessionManager === owner.sessionManager && (!parked.sessionId || parked.sessionId === owner.sessionId)
		: parked.key === owner.storageKey));
}

/** Drop only the departing foreground's state. Other archives can have the
 * same transcript ID (or their own paused SDK runner). */
export function forgetForegroundArchive(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	const key = owner.storageKey;
	if (!key) return;
	for (const parked of departingHandoffs(owner, new Set([key]))) forgetHandoff(parked);
	if (state.activeEphemeralKey === key) state.activeEphemeralKey = undefined;
	if (state.preservedEphemeralKeys.has(key)) recordEphemeralRosterCleanupOnExit(key, LAUNCH_CWD);
	const token = state.managerTokens.get(owner.sessionManager);
	if (token && buildWorkerSessionKey(token.sessionId, undefined, token.token) === key) state.managerTokens.delete(owner.sessionManager);
	state.sessionStateFallback.delete(key);
	state.preservedPendingToolsBySession.delete(key);
	purgePreservedEphemeralKeys(state.activeEphemeralKey);
	maybeDetachGlobalSignalHandlers();
}

/** A path/key migration must not open a new store while this foreground's
 * old writers or their lease are still live. Unrelated keys can proceed. */
export function pendingForegroundStop(owner: ForegroundOwner, keys: ReadonlySet<string>): Promise<void> | undefined {
	const shared = getSharedLifecycle();
	const stops = new Set<Promise<void>>();
	for (const key of keys) {
		const stop = shared.retiringFleets.get(key);
		if (stop) stops.add(stop);
	}
	for (const [stop, departing] of shared.retiringForegrounds) {
		if (departing.sessionManager === owner.sessionManager && departing.sessionId === owner.sessionId &&
			(!departing.storageKey || keys.has(departing.storageKey))) stops.add(stop);
	}
	for (const parked of departingHandoffs(owner, keys)) stops.add(parked.stopped);
	return stops.size ? Promise.all(stops).then(() => undefined) : undefined;
}

/** Do not make a host session hook depend on indefinite OS/lease recovery.
 * Timing out never cancels the actual observation or unlocks the store. */
export async function waitForForegroundStop(stopped: Promise<void>, timeout = 1_000): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			stopped.then(() => true, () => false),
			new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeout); }),
		]);
	} finally { clearTimeout(timer); }
}

export function adoptRetainedFleet(fleet: FleetSession): FleetSession {
	return FleetSession.adopt(fleet, LAUNCH_CWD);
}

export function purgePreservedEphemeralKeys(keepKey?: string): void {
	const state = getSharedLifecycle();
	for (const key of [...state.preservedEphemeralKeys]) {
		if (key === keepKey || parkedFleets().some(parked => parked.key === key)) continue;
		if (cleanupPreservedEphemeralWorkerDir(key, LAUNCH_CWD)) {
			state.preservedEphemeralKeys.delete(key);
		}
	}
}

export function maybeDetachGlobalSignalHandlers(): void {
	const state = getSharedLifecycle();
	if (
		state.fleet ||
		state.retiring.size > 0 ||
		state.retiringFleets.size > 0 ||
		state.preservedEphemeralKeys.size > 0 ||
		!state.exitListener
	) {
		return;
	}
	const listener = state.exitListener;
	state.exitListener = undefined;
	process.off("exit", listener);
	state.unregisterSigint?.();
	state.unregisterSigint = undefined;
}

function trackGlobalRetiringWorker(target: ChristinaWorkerManager): void {
	const state = getSharedLifecycle();
	if (target.isCleanupCompleted()) {
		state.retiring.delete(target);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
		return;
	}
	state.retiring.add(target);
	attachGlobalSignalHandlers();
	target.onCleanupComplete(() => {
		state.retiring.delete(target);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
	});
}

/** Disposal may return before the OS confirms exit. Only `stopped` lets a
 * successor reopen the same store; ordinary shutdown can return earlier. */
export function retireFleet(fleet: FleetSession, sync: boolean, keepArchive = false, owner?: ForegroundOwner): {
	disposal: Promise<void>;
	stopped: Promise<void>;
} {
	const state = getSharedLifecycle();
	// Only the departing owner explicitly closes its own session. Do not
	// classify a parked handoff, stale-fleet cleanup or sync kill as a quit.
	const normalExit = !sync && !keepArchive && owner !== undefined && owner === state.owner &&
		state.fleet === fleet && owner.storageKey === fleet.key;
	if (state.fleet === fleet) {
		owner ??= state.owner;
		state.fleet = undefined;
	}
	const managers = fleet.retire(normalExit);
	if (fleet.ephemeral) {
		// Record the exact archive generation before giving up ownership.
		if (!keepArchive) recordEphemeralRosterCleanupOnExit(fleet.key, LAUNCH_CWD);
		state.preservedEphemeralKeys.add(fleet.key);
		if (keepArchive) state.activeEphemeralKey = fleet.key;
		else if (state.activeEphemeralKey === fleet.key) state.activeEphemeralKey = undefined;
	}
	const stopped = fleet.waitForRelease(managers);
	state.retiringFleets.set(fleet.key, stopped);
	if (owner) state.retiringForegrounds.set(stopped, {
		sessionManager: owner.sessionManager, sessionId: owner.sessionId, storageKey: owner.storageKey,
	});
	void stopped.then(() => {
		if (state.retiringFleets.get(fleet.key) === stopped) state.retiringFleets.delete(fleet.key);
		state.retiringForegrounds.delete(stopped);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
	});
	for (const manager of managers) trackGlobalRetiringWorker(manager);
	if (sync) {
		for (const manager of managers) manager.dispose(true, { preserveEphemeralDir: keepArchive });
		return { disposal: Promise.resolve(), stopped };
	}
	const disposal = Promise.allSettled(managers.map(async manager => {
		await manager.disposeAsync({ preserveEphemeralDir: keepArchive });
	})).then(() => undefined);
	return { disposal, stopped };
}

/** A failed or abandoned hot handoff is not a real session exit. Keep its
 * archives and notices available without scheduling any worker restart. */
export function parkFleet(fleet: FleetSession, owner: ForegroundOwner): Promise<void> {
	adoptRetainedFleet(fleet);
	const previous = pendingFleetHandoff(fleet.key, owner);
	// An attempt that never committed does not replace the original intent.
	// Preserve its notices as well as any newly buffered by this binding.
	// A parked fleet loses its in-memory event map. Restore protected
	// notices from the original tickets instead of replaying anonymous copies.
	const notices = [...(previous?.notices ?? []), ...fleet.takeNotices().filter(notice => !fleet.reportEventId(notice))];
	const activation = owner.activation;
	const { disposal, stopped } = retireFleet(fleet, false, true, owner);
	const state = getSharedLifecycle();
	if (previous) forgetHandoff(previous);
	if (state.lateReload) state.otherParkedFleets.add(state.lateReload);
	state.lateReload = {
		key: fleet.key, notices, stopped,
		noticeBatchId: previous?.noticeBatchId,
		sessionManager: owner.sessionManager, sessionId: owner.sessionId,
		activation: !activation?.key || activation.key === fleet.key ? activation : undefined,
	};
	return disposal;
}

function disposeAllGlobalWorkersSync(): void {
	const state = getSharedLifecycle();
	if (state.fleet) void retireFleet(state.fleet, true);
	for (const key of state.preservedEphemeralKeys) recordEphemeralRosterCleanupOnExit(key, LAUNCH_CWD);
	for (const manager of [...state.retiring]) manager.dispose(true);
	state.activeEphemeralKey = undefined;
	clearParkedFleets();
	state.sessionStateFallback.clear();
	purgePreservedEphemeralKeys();
	maybeDetachGlobalSignalHandlers();
}

export function attachGlobalSignalHandlers(): void {
	const state = getSharedLifecycle();
	if (state.exitListener) return;
	const listener = () => disposeAllGlobalWorkersSync();
	state.exitListener = listener;
	process.on("exit", listener);
	state.unregisterSigint = registerSigintCleanup(listener);
}
