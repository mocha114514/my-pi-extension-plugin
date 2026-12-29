/**
 * Background process controller for one stable christina worker slot.
 *
 * Each worker owns its own directory within the foreground session roster. Unlike subagents,
 * the worker runs with full Pi capabilities (all built-in tools, MCP servers,
 * and extensions including subagent), while `MPEP_CHRISTINA_WORKER=1` keeps
 * christina-mode itself inactive and silences duplicate worker notifications.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ChristinaConfig } from "../config.ts";
import { NavigationReceiptStore, type NavigationResultWithReceipt } from "./navigation/receipts.ts";
import { workerDir } from "../paths.ts";
import { workerText } from "../protocol.ts";
import { ChristinaRosterStore } from "../roster/store.ts";
import { ChristinaRpcClient, type RpcUIResponder } from "../rpc-client.ts";
import { WORKER_SLOT_FILE } from "../roster/worker-name.ts";
import {
	DELETE_CANCEL_PREFIX,
	type DeleteApprovalDecision,
} from "../../shared/delete-approval.ts";
import { requireGuardAdmission } from "./guard-channel.ts";
import { WorkerActivity } from "./control/activity.ts";
import { ASK_AVAILABILITY_COMMAND, syncWorkerAskAvailability } from "./control/ask-availability.ts";
import { ABORT_QUEUE_COMMAND } from "./task-queue/withdrawal.ts";
import { WorkerAbort, type WorkerAbortResult } from "./control/abort.ts";
import { decodeWorkerTaskBoundary, TASK_BOUNDARY_PREFIX } from "./task-queue/boundaries.ts";
import { isRelayApprovalId, WorkerApprovalBroker, type SubmittedWorkerApproval, type WorkerApprovalDetail } from "./approvals/broker.ts";
import type { DirectRetirement } from "./approvals/lifetime.ts";
import { WorkerRelayApprovals } from "./approvals/relay.ts";
import { captureReportOwner } from "./reports/ownership.ts";
import { REPORT_ENV } from "./reports/protocol.ts";
import { planWorkerLaunch } from "./launch/plan.ts";
import { createLaunchDefaults, type WorkerLaunchOverrides } from "./launch/settings.ts";
import { cleanupPreservedEphemeralWorkerDir } from "./session/ephemeral-cleanup.ts";
import {
	authorizeReleaseCommand, createManagedRpcClient, drainedReleaseExit, requestGuardedRelease, type IdleReleaseAttempt,
} from "./release/client.ts";
import { WorkerPrompt } from "./control/prompt.ts";
import { COMPACT_COMMAND, WorkerCompaction } from "./control/compact.ts";
import { waitWithSignal, WorkerMutationQueue } from "./control/queue.ts";
import { loadWorkerMeta, withReleaseIdentity, writeWorkerMeta } from "./session/metadata.ts";
import { ChristinaLifecycleLock } from "./locking/directory-lock.ts";
import {
	decodeNavigationReceipt,
	NAVIGATION_CAPABILITY,
	NAVIGATION_COMMAND,
	NAVIGATION_PREFIX,
	validateExpectedSessionId,
	validateExpectedInstanceId,
	validateNavigationRequest,
	type NavigationInput,
	type NavigationResult,
} from "./navigation/commands.ts";
import { NavigationDispatch } from "./navigation/dispatch.ts";
import { fetchVerifiedTree, type VerifiedTree } from "./navigation/tree-channel.ts";
import { inspectSnapshot, type InspectionQuery, type InspectionResult } from "../tool-pages/inspection.ts";
import {
	decodeReleaseRefusal,
	isReservedReleaseCommand,
	RELEASE_CAPABILITY,
	RELEASE_COMMAND,
	RELEASE_IDENTITY_UNRESOLVED,
	RELEASE_PREFIX,
	RELEASE_REFUSALS,
	releaseIdentityUnresolved,
	sameReleaseIdentity,
	setReleaseIdentityUnresolved,
	validateReleaseIdentity,
	type ReleaseIdentity,
	type ReleaseRefusal,
} from "./release/guard.ts";
import {
	checkExistingSessionIdentityConflict,
	createWorkerSessionFile,
	ensureSessionMatchesCwd,
	findExistingSessionFile,
} from "./session/files.ts";
import {
	isSamePath,
	CHRISTINA_COMPACT_PREFIX,
	sanitizeControlText,
	WORKER_LEASE_DIR,
	type ModelDescriptor,
	type PendingWorkerApproval,
	type ChristinaWorkerHooks,
	type WorkerMeta,
	type WorkerSnapshot,
	type WorkerStatus,
} from "./types.ts";

export class ChristinaWorkerManager {
	readonly dir: string;
	private readonly interruption = new WorkerAbort();
	private readonly activity = new WorkerActivity({
		askBridge: () => this.hooks.askBridge?.(),
		dispatchAnswer: (text, signal, send) => this.enqueueInstruction(text, "steer", signal, send),
		abortBlocked: () => Boolean(this.interruption.phase),
		currentClient: () => this.client,
		generation: () => this.generation,
		backgroundAllowed: client => this.backgroundRpcAllowed(client),
		meta: () => this.meta,
		persistMeta: () => { this.writeMeta(this.meta); },
		refreshIdentity: state => this.refreshIdentity(state),
		cancelPendingApprovals: (id, retirement) => this.cancelPendingApprovals(id, retirement),
		clearSeenApprovals: () => this.approvals.clearSeen(),
		approvalSize: () => this.approvals.size,
		approvalRevision: () => this.approvals.revision,
		deferSettlement: () => {
			if (!this.idleRelease) return;
			this.idleRelease.disturbed = true;
			this.idleRelease.resumeSettlement = true;
		},
		deferCompaction: () => {
			if (this.idleRelease) this.idleRelease.resumeCompaction = true;
		},
		onPromptError: (event, message) => this.prompt.onError?.(event, message),
		promptDispatch: () => this.prompt.inflight,
		stallTimeoutSeconds: () => this.config.stallTimeoutSeconds,
		workerId: () => this.workerId,
		statusCall: view => this.statusCall(view),
		restartCall: () => this.controlCall("restart"),
		recordRunCompletion: (event, output) => {
			// Record once via the split hook when available so notification never duplicates persistence.
			if (this.hooks.onRunCompletion) return this.hooks.onRunCompletion(event, output);
			return () => this.hooks.onWakeup(event);
		},
		hooks: {
			onStateChange: () => {
				this.hooks.onStateChange();
				if (this.status === "idle" || this.status === "error") this.refreshReportHandoff();
			},
			onWakeup: event => this.hooks.onWakeup(event),
		},
	});
	private get status(): WorkerStatus { return this.activity.status; }
	private set status(value: WorkerStatus) { this.activity.status = value; }

	private meta: WorkerMeta;
	private client: ChristinaRpcClient | undefined;
	private reportHandoff?: (pause: boolean) => void;
	private approvalRequired = false;
	private lastStderr: string | undefined;
	private disposed = false;
	private disposal?: Promise<void>;
	private syncDisposed = false;
	private cleanupCompleted = false;
	private cleanupListeners = new Set<() => void>();
	private generation = 0;
	private generationAbort = new AbortController();
	private startingClient: ChristinaRpcClient | undefined;
	private retiringClient: ChristinaRpcClient | undefined;
	private detachRetiringExit?: () => void;
	private detachRetiringUI?: () => void;
	private startupPromise: Promise<void> | undefined;
	private activeShutdownPromise: Promise<boolean> | undefined;
	private deferredFinalizerStarted = false;
	private readonly mutations = new WorkerMutationQueue();
	private activeRequests = 0;
	private idleRelease: IdleReleaseAttempt | undefined;
	private idleShutdownUncertain = false;
	private navigation?: NavigationDispatch;
	private navigationRun = 0;
	private navigationGeneration = 0;
	private readonly navigationReceipts = new NavigationReceiptStore<ChristinaRpcClient>();
	// Same process and session ID do not imply the same branch for a stats request already in flight.
	private approvals = new WorkerApprovalBroker();
	private relays = new WorkerRelayApprovals();
	private readonly compaction = new WorkerCompaction();
	private readonly prompt = new WorkerPrompt(() => this.generation);
	private detachListeners: Array<() => void> = [];
	private externalSessionWarnedFor: string | undefined;
	private sessionIdentityConflict: string | undefined;
	/** Keep the recorded relocation evidence separate from the next launch's cwd. */
	private legacyPinCwd: string | undefined;

	private resumedSession = false;
	get isResumedSession(): boolean { return this.resumedSession; }
	readonly mainSessionId: string;
	readonly storageKey: string;
	readonly workerId: string;
	private readonly legacyWindowsKey: string | undefined;
	private readonly mainSessionFile: string | undefined;
	private readonly cwd: string;
	private readonly launchCwd: string;
	private config: ChristinaConfig;
	private readonly inheritModel: string | undefined;
	private readonly inheritProvider: string | undefined;
	private readonly inheritModelId: string | undefined;
	private availableModels: readonly ModelDescriptor[];
	private verifyApiKeyForProvider?: (provider: string, apiKey: string) => Promise<boolean>;
	private readonly inheritThinking: string;
	private readonly launchOverrides: WorkerLaunchOverrides | undefined;
	private projectTrusted: boolean | undefined;
	readonly ephemeral: boolean;
	private readonly hooks: ChristinaWorkerHooks;
	private readonly dirLock: ChristinaLifecycleLock;
	private roster: ChristinaRosterStore | undefined;
	private ownsRoster = false;

	constructor(
		mainSessionId: string,
		storageKey: string,
		cwd: string,
		launchCwd: string,
		config: ChristinaConfig,
		inheritModel: string | undefined,
		inheritThinking: string,
		projectTrusted: boolean | undefined,
		ephemeral: boolean,
		hooks: ChristinaWorkerHooks,
		inheritProvider?: string,
		inheritModelId?: string,
		availableModels: readonly ModelDescriptor[] = [],
		verifyApiKeyForProvider?: (provider: string, apiKey: string) => Promise<boolean>,
		legacyWindowsKey?: string,
		mainSessionFile?: string,
		workerId = "w1",
		launchOverrides?: WorkerLaunchOverrides,
	) {
		this.mainSessionId = mainSessionId;
		this.storageKey = storageKey;
		this.workerId = workerId;
		this.legacyWindowsKey = legacyWindowsKey;
		this.mainSessionFile = mainSessionFile;
		this.cwd = cwd;
		this.launchCwd = launchCwd;
		this.config = config;
		this.inheritModel = inheritModel;
		this.inheritProvider = inheritProvider;
		this.inheritModelId = inheritModelId;
		this.availableModels = availableModels;
		this.verifyApiKeyForProvider = verifyApiKeyForProvider;
		this.inheritThinking = inheritThinking;
		this.launchOverrides = launchOverrides;
		this.projectTrusted = projectTrusted;
		this.ephemeral = ephemeral;
		this.hooks = hooks;
		this.dir = workerDir(storageKey, workerId, launchCwd);
		this.dirLock = new ChristinaLifecycleLock(path.join(this.dir, WORKER_LEASE_DIR));
		this.roster = ChristinaRosterStore.current(storageKey, launchCwd);
		const loaded = this.loadOrInitMeta();
		this.meta = loaded.meta;
		this.resumedSession = loaded.resumed;
	}

	/** Hot reload replaces host capabilities, never the child's immutable launch defaults. */
	rebindRuntime(config: ChristinaConfig, models: readonly ModelDescriptor[], trusted: boolean | undefined,
		verify: (provider: string, apiKey: string) => Promise<boolean>): void {
		this.config = config;
		this.availableModels = models;
		this.projectTrusted = trusted;
		this.verifyApiKeyForProvider = verify;
	}

	get guardAdmission() { return this.client?.guardAdmission; }

	setApprovalRequired(required: boolean): void {
		this.approvalRequired = required;
		this.client?.setApprovalRequired(required);
	}

	private assertDispatchAllowed(): void {
		if (this.approvalRequired) requireGuardAdmission(this.workerId, this.guardAdmission);
	}

	// The roster must retire a restricted writer via releaseIdle, not the
	// ordinary forced recovery path. Recheck inside the startup barrier.
	private assertRecoveryAllowed(): void {
		if (this.client && (this.approvalRequired || this.guardAdmission === "invalid")) {
			requireGuardAdmission(this.workerId, this.guardAdmission);
		}
	}

	private creationDefaults() {
		return createLaunchDefaults(
			this.inheritModel,
			this.inheritProvider,
			this.inheritModelId,
			this.inheritThinking,
			this.launchOverrides,
		);
	}

	private statusCall(view: "summary" | "tree" = "summary"): string {
		return `christina_status({ workerId: "${this.workerId}", view: "${view}" })`;
	}

	private controlCall(action: "abort" | "restart" | "reset" | "compact"): string {
		return `christina_control({ workerId: "${this.workerId}", action: "${action}" })`;
	}

	// Both queues fence mutations and release. Only the direct queue is a
	// worker activity pause and participates in the activity port above.
	private get hasPendingApprovals(): boolean {
		return this.approvals.size > 0 || this.relays?.busy === true;
	}

	private approvalListCall(): string {
		return `christina_approval({ workerId: "${this.workerId}", action: "list" })`;
	}

	private acquireOwnership(): { ok: true; continuousOwnership: boolean } | { ok: false; holderPid?: number } {
		if (!this.roster) {
			this.roster = ChristinaRosterStore.current(this.storageKey, this.launchCwd);
			if (!this.roster) {
				// Keep the original standalone w1 manager usable without a pool.
				this.roster = ChristinaRosterStore.open(this.storageKey, this.launchCwd, {
					cwd: this.cwd,
					mainSessionFile: this.mainSessionFile,
					legacyWindowsKey: this.legacyWindowsKey,
				});
				this.ownsRoster = true;
				if (this.workerId === "w1" && this.roster.ids().length === 0) this.roster.allocate();
			}
		}
		if (!this.roster.ids().includes(this.workerId)) throw new Error(`Christina worker slot ${this.workerId} is not allocated.`);
		return this.dirLock.acquireOwnership();
	}

	private loadOrInitMeta() {
		const loaded = loadWorkerMeta({
			dir: this.dir, ephemeral: this.ephemeral, cwd: this.cwd, mainSessionFile: this.mainSessionFile,
			creationDefaults: this.creationDefaults(), config: this.config,
			inheritModel: this.inheritModel, inheritThinking: this.inheritThinking,
		});
		this.sessionIdentityConflict = loaded.conflict;
		this.legacyPinCwd = loaded.legacyPinCwd;
		return loaded;
	}

	private writeMeta(meta: WorkerMeta, flush = false): boolean {
		return this.dirLock.verifyCurrentOwnership().ok && writeWorkerMeta(this.dir, meta, flush);
	}

	/** Compatibility entry point: report startup failure without rejecting. */
	async start(): Promise<void> {
		if (this.disposed) return;
		try {
			await this.startReady();
		} catch (error) {
			if (this.disposed) return;
			const msg = sanitizeControlText(error instanceof Error ? error.message : String(error), 220);
			this.meta.lastError = msg;
			if (this.status === "starting") this.activity.setStatus("error");
			this.hooks.onWakeup({
				eventType: "worker_startup_failed",
				summary: "Worker startup failed.",
				workerError: workerText(msg),
				nextActions: [
					{ tool: "christina_status", args: { workerId: this.workerId } },
					{ tool: "christina_control", args: { action: "restart", workerId: this.workerId } },
				],
			});
		}
	}

	/** Resolve only after the worker has completed the RPC handshake. */
	async startReady(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.assertAcceptingWork();
		if (this.startupPromise) {
			await waitWithSignal(this.startupPromise, signal);
		} else if (!this.client?.alive || this.client.hasExited() || this.status === "crashed") {
			await this.runSpawnWithBarrier(this.generation, signal);
			if (this.startupPromise) await waitWithSignal(this.startupPromise, signal);
		}
		this.assertAcceptingWork();
		if (!this.client?.alive || this.client.hasExited() || this.status === "crashed" || this.status === "starting") {
			throw new Error(this.meta.lastError || "Worker failed to become RPC-ready.");
		}
	}

	private runWithBarrier<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		// Publish `startupPromise` for ALL spawns/resets (start, restart, reset)
		// BEFORE tearing down the prior client so concurrent `christina_send` calls
		// wait until the new worker is ready instead of racing teardown.
		const prior = this.startupPromise;
		let committed = false;
		const run = Promise.resolve(prior).then(() => {
			signal?.throwIfAborted();
			committed = true;
			return fn();
		});
		const barrier = run.then(() => undefined, () => undefined).finally(() => {
			if (this.startupPromise === barrier) {
				this.startupPromise = undefined;
			}
		});
		this.startupPromise = barrier;
		return waitWithSignal(run, signal, () => !committed);
	}

	private runSpawnWithBarrier(expectedGen: number, signal?: AbortSignal): Promise<boolean> {
		return this.runWithBarrier(() => this.spawnProcess(expectedGen, signal));
	}

	private async spawnProcess(expectedGen = this.generation, signal?: AbortSignal): Promise<boolean> {
		signal?.throwIfAborted();
		if (this.disposed || expectedGen !== this.generation) return false;
		if (releaseIdentityUnresolved(this.dir)) {
			throw new Error(`${RELEASE_IDENTITY_UNRESOLVED} ${this.recoveryGuidance()}`);
		}
		const stopped = await this.cleanupClient(false);
		if (!stopped) {
			const msg = "Previous worker process is still alive after stop timeout; refusing to spawn a second writer.";
			this.meta.lastError = msg;
			this.activity.setStatus("error");
			throw new Error(msg);
		}
		if (this.disposed || expectedGen !== this.generation) return false;

		signal?.throwIfAborted();
		this.idleShutdownUncertain = false;
		const lock = this.acquireOwnership();
		if (!lock.ok) {
			const holderDesc = lock.holderPid ? ` (PID ${lock.holderPid})` : "";
			const msg = `Another active Pi session${holderDesc} already owns this worker session directory; refusing concurrent start to protect session history.`;
			this.meta.lastError = msg;
			this.activity.setStatus("error");
			throw new Error(msg);
		}
		if (!lock.continuousOwnership) {
			const loaded = this.loadOrInitMeta();
			this.meta = loaded.meta;
			this.resumedSession = loaded.resumed;
		}
		// A rejected reset does not change the live manager's cached state.
		// Revalidate the archive even when a continuous lease skips metadata reload.
		const conflict = this.sessionIdentityConflict ?? (lock.continuousOwnership
			? checkExistingSessionIdentityConflict(this.dir, this.ephemeral, this.cwd, this.mainSessionFile)
			: undefined);
		if (conflict || releaseIdentityUnresolved(this.dir)) {
			const msg = conflict ?? RELEASE_IDENTITY_UNRESOLVED;
			this.dirLock.releaseOwnership();
			this.meta.lastError = msg;
			this.activity.setStatus("error");
			throw new Error(msg);
		}

		this.activity.setStatus("starting");
		this.activity.prepareForLaunch();
		this.interruption.reset();
		this.approvals.clearSeen();
		this.lastStderr = undefined;

		const sessionLookup = findExistingSessionFile(this.dir, this.meta.sessionId, true, this.meta.sessionFile,
			this.meta.pinFormat === undefined ? this.legacyPinCwd : undefined);
		if (sessionLookup.recoveryBlocked) {
			const msg = sessionLookup.reason ?? "Preserved recoverable worker transcript artifacts on disk.";
			this.meta.lastError = msg;
			this.activity.setStatus("error");
			throw new Error(msg);
		}
		this.resumedSession = Boolean(sessionLookup.file);
		let launch: Awaited<ReturnType<typeof planWorkerLaunch>>;
		try {
			// Reserve fresh paths exclusively; never allow Pi to scan by ID. For
			// recovered prefixes, pin the verified path before cwd alignment changes its header.
			const file = sessionLookup.file ?? createWorkerSessionFile(this.dir, this.meta.sessionId, this.cwd);
			if (this.meta.sessionFile !== file || this.meta.pinFormat !== "exact-v1") {
				const verified: WorkerMeta = { ...this.meta, sessionFile: file, pinFormat: "exact-v1" };
				if (!this.writeMeta(verified, true)) throw new Error("Could not persist the verified worker transcript path.");
				this.meta = verified;
			}
			const aligned = sessionLookup.file ? ensureSessionMatchesCwd(this.dir, file, this.cwd, this.meta) : { file, cwdMatches: true };
			if (sessionLookup.warning) {
				this.hooks.onWakeup({
					eventType: "worker_transcript_recovery",
					summary: sessionLookup.warning,
				});
			}
			launch = await planWorkerLaunch({
				cwd: this.cwd, dir: this.dir, launchCwd: this.launchCwd, config: this.config,
				creationDefaults: this.creationDefaults(), meta: this.meta, existingFile: aligned.file, sessionMatchesCwd: aligned.cwdMatches,
				askBridge: this.hooks.askBridge?.(),
				projectTrusted: this.projectTrusted, availableModels: this.availableModels,
				verifyApiKeyForProvider: this.verifyApiKeyForProvider, workerStartupEnv: this.dirLock.workerStartupEnv(),
				checkCurrent: () => this.assertActive(expectedGen, signal),
			});
			this.assertActive(expectedGen, signal);
		} catch (error) {
			if (this.disposed || expectedGen !== this.generation) return false;
			const msg = sanitizeControlText(error instanceof Error ? error.message : String(error), 220);
			this.meta.lastError = `Failed to prepare the worker launch: ${msg}`;
			this.activity.setStatus("error");
			throw new Error(this.meta.lastError, { cause: error });
		}
		const { args, env, model, thinking } = launch;
		this.meta.cwd = this.cwd;
		this.meta.mainSessionFile = this.mainSessionFile;
		this.meta.model = model;
		this.meta.thinking = thinking;
		this.writeMeta(this.meta);
		const scope = this.hooks.reportScope?.();
		if (scope) env[REPORT_ENV] = "1";
		const client = createManagedRpcClient(this.meta.cwd, args, env);
		client.setApprovalRequired(this.approvalRequired);
		this.client = client;
		if (client.askChannel) client.onWorkerRebind = () => {
			if (this.client === client) this.revokeQuestions();
		};
		client.onRadiusPayg = () => {
			if (this.client === client && !this.disposed) this.hooks.onRadiusPayg?.();
		};
		client.onWorkerSupplement = (sessionId, message) => {
			if (this.generation !== expectedGen || !this.backgroundRpcAllowed(client) || client.hasExited() ||
				sessionId !== this.meta.sessionId || !this.dirLock.verifyCurrentOwnership().ok) return false;
			return this.hooks.onSupplement?.(message) === true;
		};
		this.relays.bind(client, this.workerId);
		this.startingClient = client;

		this.detachListeners.push(client.onEvent((event) => this.handleRpcEvent(client, event)));
		this.detachListeners.push(client.onProcessExit(() => {
			// A pipe failure does not end a remote mutation. A confirmed drain does.
			if (this.client !== client) return;
			this.compaction.retire(client);
			this.dirLock.updateLockWorkerPid(undefined);
		}));
		this.detachListeners.push(client.onExit((code) => this.handleRpcExit(client, code)));
		this.detachListeners.push(client.onUIRequest((msg, respond) => this.handleUIRequest(client, msg, respond)));

		try {
			signal?.throwIfAborted();
			// Pin before yielding to process startup. The same client, manager
			// generation and both original leases must still own every new send.
			const owner = scope && captureReportOwner(scope, this.workerId, this.dir, this.dirLock, () => this.meta, () =>
				!this.disposed && this.generation === expectedGen && this.client === client &&
				this.mainSessionId === scope.mainSessionId && this.storageKey === scope.storageKey &&
				this.mainSessionFile === scope.mainSessionFile && this.ephemeral === !scope.mainSessionFile &&
				this.roster === scope.store && ChristinaRosterStore.current(this.storageKey, this.launchCwd) === scope.store);
			await client.start((pid) => {
				// The supervisor still holds the writer at its gate. Throwing here
				// prevents authorization; after publication, report the actual startup result.
				this.assertActive(expectedGen, signal);
				if (!this.dirLock.updateLockWorkerPid(pid)) {
					throw new Error("Failed to record spawned worker PID in lock files.");
				}
			}, process.platform === "win32" ? this.operationSignal(signal) : undefined);
			if (this.disposed || expectedGen !== this.generation || this.client !== client) {
				if (this.startingClient === client) this.startingClient = undefined;
				await client.gracefulStop().catch(() => client.killSync());
				return false;
			}
			// Startup is already committed. A caller losing interest after spawn
			// must not leave a half-negotiated client usable as a legacy one.
			if (owner) {
				await client.negotiateReports({
					...owner,
					observeHandoff: change => {
						if (owner.current()) this.reportHandoff = change;
					},
				}, this.generationAbort.signal, taking => this.allowReportHandoff(client, taking));
			}
			this.startingClient = undefined;
			await this.refreshStateFromRpc(client);
			if (this.disposed || expectedGen !== this.generation || this.client !== client) {
				await client.gracefulStop().catch(() => client.killSync());
				return false;
			}
			if (!client.alive || this.status === "crashed") {
				throw new Error(this.meta.lastError || "Worker exited during startup.");
			}
			if (this.status === "starting") this.activity.setStatus("idle");
			this.activity.startHeartbeatMonitor();
			return true;
		} catch (error) {
			if (this.startingClient === client) this.startingClient = undefined;
			if (this.disposed || expectedGen !== this.generation || this.client !== client) {
				await client.gracefulStop().catch(() => client.killSync());
				return false;
			}
			const rawStderr = client.stderrText().trim();
			if (rawStderr) this.lastStderr = rawStderr;
			const msg = sanitizeControlText(error instanceof Error ? error.message : String(error), 220);
			this.meta.lastError = msg;
			this.writeMeta(this.meta);
			this.activity.setStatus("crashed");
			throw new Error(msg);
		}
	}

	/** Save the exact verified RPC identity; never turn Pi's planned lazy filename into a pin. */
	private refreshIdentity(state: Record<string, unknown>, notify = true): boolean {
		this.observeNavigationSession(state.sessionId);
		if (typeof state.sessionFile !== "string" || !state.sessionFile || releaseIdentityUnresolved(this.dir)) return false;
		if (state.sessionId === this.meta.sessionId && this.meta.sessionFile && isSamePath(this.meta.sessionFile, state.sessionFile)) return false;
		try {
			const identity = validateReleaseIdentity(this.dir, state);
			const meta = withReleaseIdentity(this.dir, this.meta, identity);
			if (meta.sessionId === this.meta.sessionId && meta.sessionFile === this.meta.sessionFile) return false;
			if (!this.writeMeta(meta, true)) return false;
			if (meta.sessionId !== this.meta.sessionId) this.revokeQuestions();
			this.meta = meta;
			this.externalSessionWarnedFor = undefined;
			return true;
		} catch {
			if (!notify) return false;
			const key = `${state.sessionId}:${state.sessionFile}`;
			if (this.externalSessionWarnedFor !== key) {
				this.externalSessionWarnedFor = key;
				const detail = sanitizeControlText(state.sessionFile, 220);
				this.meta.lastError = `Worker reported an unverified session path (${detail}); restart will return to the last verified christina session.`;
				this.hooks.onWakeup({
					eventType: "worker_session_drift",
					summary: "Worker reported an unverified session path; restart will return to the last verified christina session.",
					workerPath: workerText(detail),
				});
			}
			return false;
		}
	}

	private backgroundRpcAllowed(client: ChristinaRpcClient): boolean {
		return !this.disposed && this.client === client && client.alive && !this.idleRelease && !this.idleShutdownUncertain;
	}

	private handleRpcEvent(client: ChristinaRpcClient, event: { type: string; [key: string]: unknown }): void {
		if (this.disposed || this.client !== client) return;
		if (event.type === "queue_update") this.prompt.observeQueue(client, event);
		if (this.idleRelease && (
			event.type === "agent_start" || event.type === "tool_execution_start" || event.type === "auto_retry_start" ||
			event.type === "compaction_start" || event.type === "agent_settled" ||
			(event.type === "queue_update" && (
				!Array.isArray(event.steering) || !Array.isArray(event.followUp) || event.steering.length > 0 || event.followUp.length > 0
			))
		)) {
			this.idleRelease.disturbed = true;
		}

		this.activity.handleRpcEvent(client, event);
	}

	recoverReport(reportId: string): boolean {
		const client = this.client;
		return !this.disposed && !!client?.alive && !client.hasExited() && client.reportTask === reportId &&
			this.activity.recoverReport(client);
	}

	holdsReportWake(reportId: string, wake: () => void): boolean {
		return !!this.client?.alive && this.client.reportTask === reportId && this.activity.holdsCompletion(wake);
	}

	private confirmSettled(client: ChristinaRpcClient, attempt: number): Promise<void> {
		return this.activity.confirmSettled(client, attempt);
	}

	private refreshStateFromRpc(client: ChristinaRpcClient, options?: Parameters<WorkerActivity["refreshStateFromRpc"]>[1]): Promise<void> {
		return this.activity.refreshStateFromRpc(client, options);
	}

	private handleUIRequest(
		client: ChristinaRpcClient,
		message: Record<string, unknown>,
		respond: RpcUIResponder,
	): boolean {
		if ((this.client === client || this.retiringClient === client) && message.method === "notify" &&
			typeof message.message === "string" && message.message.startsWith(CHRISTINA_COMPACT_PREFIX)) {
			this.compaction.notify(client, message.message);
			return true;
		}
		if (this.disposed || this.client !== client) return false;
		const relayed = this.relays.handle(client, message, respond, event => {
			if (this.idleRelease) this.idleRelease.disturbed = true;
			this.hooks.onWakeup(event);
		});
		if (relayed !== undefined) return relayed;
		if (message.method === "notify" && typeof message.message === "string" &&
			message.message.startsWith(TASK_BOUNDARY_PREFIX)) {
			const boundary = decodeWorkerTaskBoundary(message.message);
			if (boundary) this.activity.handleTaskBoundary(boundary);
			return true;
		}
		if (message.method === "notify" && typeof message.message === "string" &&
			message.message.startsWith(RELEASE_PREFIX)) {
			const attempt = this.idleRelease;
			const body = message.message.slice(RELEASE_PREFIX.length);
			if (attempt?.refuse && body.startsWith(`${attempt.nonce}:`)) {
				const receipt = body.slice(attempt.nonce.length + 1);
				if (receipt === "shutdown") attempt.shutdownConfirmed = true;
				else {
					const refusal = decodeReleaseRefusal(receipt);
					if (refusal) attempt.refuse(refusal);
				}
			}
			return true;
		}
		if (message.method === "notify" && typeof message.message === "string" &&
			message.message.startsWith(NAVIGATION_PREFIX)) {
			const receipt = decodeNavigationReceipt(message.message);
			const op = this.navigation;
			if (receipt && this.navigationGeneration === this.generation && op?.claim(client, receipt.nonce, receipt.result)) {
				void this.finishNavigation(client, op, receipt.result);
			}
			// Unmatched receipts are protocol traffic, never worker output or a wakeup.
			return true;
		}
		if (message.method === "notify" && typeof message.message === "string" &&
			message.message.startsWith(DELETE_CANCEL_PREFIX)) {
			const cancelledToolCallId = message.message.slice(DELETE_CANCEL_PREFIX.length);
			this.cancelPendingApprovals(cancelledToolCallId);
			return true;
		}
		if (message.method === "notify" && typeof message.message === "string") {
			// Unknown UI strings are not extension-command results. Activity and
			// prompt acknowledgements are both model-visible. The transport has
			// already consumed any verified Radius transition on its UI-only path.
			this.activity.touchHeartbeat();
			return true;
		}
		const captured = this.approvals.tryCaptureDeletePrompt(message, respond, this.activity.directApprovals);
		if (!captured) {
			return false;
		}
		if (this.idleRelease) this.idleRelease.disturbed = true;
		this.activity.touchHeartbeat();
		this.activity.setStatus("waiting_approval");
		this.hooks.onWakeup({
			eventType: "worker_awaiting_deletion_approval",
			requestId: captured.requestId,
			summary:
				"Worker awaits deletion approval. Inspect the command, path, and triggered rules, " +
				"explain them clearly to the user, and wait for explicit authorization before approving or denying.",
			nextActions: [{ tool: "christina_approval", args: { action: "list", workerId: this.workerId } }],
		});
		return true;
	}

	/** Called synchronously before normal foreground retirement detaches the
	 * client. Crashes, disconnected pipes and guarded releases own other paths. */
	shutdownConflict(): string | undefined {
		const client = this.client;
		if (this.disposed || !client?.alive || client.hasExited() || this.status === "crashed" ||
			this.startingClient === client || this.idleRelease || this.idleShutdownUncertain) return;
		const binding = client.abortQueue?.binding;
		if (!binding || binding.sessionId !== this.meta.sessionId) return;
		if (!this.prompt.shutdownConflict(client) || !this.dirLock.verifyCurrentOwnership().ok) return;
		// Re-read, rather than publishing a sample taken before the lease check.
		if (this.client !== client || client.abortQueue.binding !== binding || !client.alive || client.hasExited()) return;
		return this.prompt.shutdownConflict(client);
	}

	private handleRpcExit(client: ChristinaRpcClient, code: number | null): void {
		if (this.disposed || this.client !== client) return;
		this.navigationReceipts.clear();
		const release = this.idleRelease;
		if (release && !release.disturbed && !this.hasPendingApprovals && drainedReleaseExit(client, code, release)) return;
		this.relays.disconnect();
		this.navigation?.retire();
		this.compaction.disconnect(client);
		if (client.isProcessConfirmedDead()) this.compaction.retire(client);
		this.cancelPendingApprovals();
		this.activity.clearTimers();
		this.activity.activeTools.clear();
		const rawStderr = client.stderrText().trim();
		if (rawStderr) this.lastStderr = rawStderr;
		const summaryStderr = rawStderr ? `: ${sanitizeControlText(rawStderr, 180)}` : "";
		const processExited = client.hasExited();
		const msg = processExited
			? `Worker process exited unexpectedly (code ${code})${summaryStderr}`
			: `Worker RPC disconnected while the process may still be alive${summaryStderr}`;
		this.meta.lastError = msg;
		this.writeMeta(this.meta);
		this.activity.setStatus("crashed");
		// During initial handshake, spawnProcess() reports the unified startup failure.
		if (this.startingClient === client) return;
		this.hooks.onWakeup({
			eventType: "worker_crashed",
			exitCode: code,
			processExited,
			summary: "Worker process exited or disconnected unexpectedly. Inform the user clearly and restart when ready to resume its saved session." +
				this.prompt.takeQueueWarning(client),
			workerError: workerText(msg),
			nextActions: [
				{ tool: "christina_status", args: { workerId: this.workerId } },
				{ tool: "christina_control", args: { action: "restart", workerId: this.workerId } },
			],
		});
	}

	private cancelPendingApprovals(toolCallId?: string, retirement?: DirectRetirement): void {
		if (retirement) this.approvals.retireDirect(retirement);
		else this.approvals.cancel(toolCallId);
		if (this.approvals.size === 0 && this.status === "waiting_approval") {
			this.activity.setStatus(this.client?.alive ? "running" : "crashed");
			if (this.client?.alive) this.activity.scheduleSettleConfirm(this.client);
		}
	}

	private clearTimersAndDetach(): ChristinaRpcClient | undefined {
		this.navigationReceipts.clear();
		this.navigation?.retire();
		this.activity.clearTimers();
		this.relays.disconnect();
		this.cancelPendingApprovals();
		for (const detach of this.detachListeners) detach();
		this.detachListeners = [];
		const client = this.client;
		this.reportHandoff = undefined;
		this.client = undefined;
		return client;
	}

	private beginClientRetirement(): ChristinaRpcClient | undefined {
		const client = this.clearTimersAndDetach();
		if (!client) return this.retiringClient;
		this.retiringClient = client;
		this.compaction.disconnect(client);
		// Normal RPC events are detached, but graceful stop may still deliver the
		// old writer's correlated compact receipt and ACK before drain is proved.
		if (this.compaction.pending) {
			this.detachRetiringUI = client.onUIRequest((message, respond) => this.handleUIRequest(client, message, respond));
		}
		// Proof of drain can arrive after the stop attempt returns.
		this.detachRetiringExit = client.onProcessExit(() => {
			if (this.retiringClient !== client || !client.isProcessConfirmedDead()) return;
			this.retireStoppedClient(client);
			if (!this.disposed) this.hooks.onStateChange();
		});
		return client;
	}

	private retireStoppedClient(client: ChristinaRpcClient): void {
		if (this.retiringClient !== client) return;
		this.compaction.retire(client);
		this.detachRetiringExit?.();
		this.detachRetiringExit = undefined;
		this.detachRetiringUI?.();
		this.detachRetiringUI = undefined;
		this.retiringClient = undefined;
		// A delayed stop must never erase a replacement writer's lease evidence.
		if (!this.client) this.dirLock.updateLockWorkerPid(undefined);
	}

	private cleanupClientSync(): boolean {
		const client = this.beginClientRetirement();
		if (!client) return true;
		try {
			client.killSync();
		} catch {
			// Already terminated.
		}
		const dead = client.isProcessConfirmedDead();
		if (dead) this.retireStoppedClient(client);
		return dead;
	}

	private async cleanupClient(sync: boolean, gracefulTimeoutMs = 15_000): Promise<boolean> {
		if (sync) {
			return this.cleanupClientSync();
		}
		if (this.activeShutdownPromise) await this.activeShutdownPromise;
		const client = this.beginClientRetirement();
		if (!client) return true;
		const stopPromise = (async (): Promise<boolean> => {
			try {
				await client.gracefulStop(gracefulTimeoutMs);
			} catch {
				client.killSync();
			}
			const confirmedDead = client.isProcessConfirmedDead();
			if (confirmedDead) this.retireStoppedClient(client);
			return confirmedDead;
		})();
		this.activeShutdownPromise = stopPromise;
		try {
			return await stopPromise;
		} finally {
			if (this.activeShutdownPromise === stopPromise) {
				this.activeShutdownPromise = undefined;
			}
		}
	}

	private recoveryGuidance(): string {
		return releaseIdentityUnresolved(this.dir)
			? `The archive identity is unverified. Preserve it for manual recovery, or use ${this.controlCall("reset")} only after the user explicitly authorizes discarding the worker's history.`
			: `Explicitly recover with ${this.controlCall("restart")} before sending new work.`;
	}

	private assertAcceptingWork(allowShutdownRecovery = false): void {
		if (this.disposed) throw new Error("Worker has been disposed.");
		if (this.idleRelease) throw new Error("Worker idle release is in progress.");
		if (this.idleShutdownUncertain && !allowShutdownRecovery) {
			throw new Error(`Worker shutdown is uncertain. Inspect ${this.statusCall()}. ${this.recoveryGuidance()}`);
		}
		this.roster?.assertOpen();
	}

	private async trackRequest<T>(fn: () => Promise<T>): Promise<T> {
		this.assertAcceptingWork();
		this.activeRequests++;
		try {
			return await fn();
		} finally {
			this.activeRequests--;
			this.refreshReportHandoff();
		}
	}

	/** Recheck a blocked offer only at a real lifecycle edge. The original
	 * dispatch revalidates its lease, branch, client and settlement itself. */
	refreshReportHandoff(pause = false): void {
		if (!this.disposed) this.reportHandoff?.(pause);
	}

	/** The mutation queue reserves synchronously. Sample it at each step,
	 * never hold its head while waiting for a pipe receipt. A custom take
	 * follows agent_start, so only that step may see the new running turn. */
	private allowReportHandoff(client: ChristinaRpcClient, taking: boolean): boolean {
		this.assertAcceptingWork();
		this.assertDispatchAllowed();
		if (!this.backgroundRpcAllowed(client) || this.activity.checkingCompactionQueue ||
			this.activity.compactionQueueWarning || this.activity.sawAgentEnd || this.interruption.phase) return false;
		const started = taking && this.status === "running";
		return (started || !this.navigationBusy()) && this.locallyIdle(started);
	}

	private locallyIdle(allowStartedTurn = false): boolean {
		return !this.navigation && !(this.interruption?.phase && this.client?.alive) &&
			!this.startupPromise && !this.activeShutdownPromise && !this.retiringClient &&
			!this.mutations.size && !this.activeRequests && !this.prompt.inflight && !this.compaction.pending &&
			!this.activity.settlementPending && !this.activity.activeTools.size &&
			(allowStartedTurn || this.activity.runStartedAt === undefined) && !this.hasPendingApprovals &&
			!this.activity.hasPendingAnswers && !this.client?.hasOutstandingRemoteCommands();
	}

	private idleReleaseBlocked(reason: string): Error {
		if (this.hasPendingApprovals) {
			return new Error(`${reason}; a deletion approval is pending. Inspect ${this.approvalListCall()} and resolve it before retrying.`);
		}
		if (this.activity.hasPendingAnswers) return new Error(`${reason}; a worker question is waiting for an answer.`);
		return new Error(`${reason}; refusing idle release. Wait for active or queued work to finish. ` +
			`If the user wants to interrupt active work, use ${this.controlCall("abort")} and wait for it to settle.`);
	}

	/** Sleep only a quiescent process, preserving its archive and stable slot. */
	async releaseIdle(signal?: AbortSignal): Promise<void> {
		this.assertAcceptingWork();
		signal?.throwIfAborted();
		if (!this.locallyIdle()) throw this.idleReleaseBlocked("Worker has active, queued, or pending work");
		const client = this.client;
		if (!client && !this.dirLock.ownsDirectory) return; // Already released.
		if (this.status === "crashed" && client?.isProcessConfirmedDead() && !this.hasLiveProcess()) {
			// Transport failure alone is not enough. Only an already-dead writer
			// may release the crashed slot without contacting or respawning Pi.
			if (!this.dirLock.verifyCurrentOwnership().ok || !this.dirLock.releaseOwnership()) {
				throw new Error("Could not release confirmed-dead worker ownership.");
			}
			this.clearTimersAndDetach();
			return;
		}
		if (!client?.alive || client.hasExited() || !this.dirLock.verifyCurrentOwnership().ok) {
			throw new Error(`Cannot confirm live worker ownership for a clean idle release. Inspect ${this.statusCall()}.`);
		}

		// Fence foreground and background RPC before draining prior requests.
		// Do not let a new command invalidate the idle snapshot used for release.
		const attempt: IdleReleaseAttempt = { nonce: randomUUID(), disturbed: false, shutdownConfirmed: false };
		this.idleRelease = attempt;
		const run = this.activity.runGeneration;
		const branch = this.activity.branchGeneration;
		const outstanding = () => client.hasOutstandingRemoteRequests();
		const canRelease = () => !this.disposed && this.client === client && !attempt.disturbed && this.locallyIdle() &&
			this.activity.runGeneration === run && this.activity.branchGeneration === branch && this.dirLock.verifyCurrentOwnership().ok;
		const checkPrecommit = () => {
			signal?.throwIfAborted();
			this.roster?.assertOpen();
			if (!canRelease() || !client.alive || client.hasExited()) throw this.idleReleaseBlocked("Worker state changed before release");
		};
		try {
			const drainBy = Date.now() + 2_000;
			while (outstanding()) {
				checkPrecommit();
				if (Date.now() >= drainBy) throw this.idleReleaseBlocked("Worker has not acknowledged earlier RPC requests");
				await delay(20, undefined, { signal });
			}
			checkPrecommit();
			const commands = await client.sendWithTimeout({ type: "get_commands" }, 5_000, signal) as {
				commands?: Array<{ name?: unknown; source?: unknown; description?: unknown }>;
			};
			checkPrecommit();
			if (!Array.isArray(commands?.commands) || !commands.commands.some(
				command => command?.name === RELEASE_COMMAND && command.source === "extension" && command.description === RELEASE_CAPABILITY,
			)) {
				throw new Error(`Worker does not expose the idle-release guard with the current proof; it was left running. To enable release, load the current christina worker extension (recover with ${this.controlCall("restart")} when safe).`);
			}
			const state = await client.sendWithTimeout({ type: "get_state" }, 5_000, signal) as Record<string, unknown>;
			checkPrecommit();
			if (outstanding() || state.isStreaming !== false || state.isCompacting !== false ||
				state.pendingMessageCount !== 0) {
				throw this.idleReleaseBlocked("Worker became busy or did not confirm it was idle");
			}
			const identity = validateReleaseIdentity(this.dir, state);
			const previous = this.meta;
			const saved = withReleaseIdentity(this.dir, previous, identity);
			const command = authorizeReleaseCommand(client, attempt.nonce, identity);
			const differs = previous.sessionId !== identity.sessionId || !previous.sessionFile || !isSamePath(previous.sessionFile, identity.sessionFile);
			const previouslyUnresolved = releaseIdentityUnresolved(this.dir);
			checkPrecommit();
			// Protect a differing provisional identity even if the foreground dies
			// before the worker's receipt can confirm or reject the sample.
			if (differs && !previouslyUnresolved) setReleaseIdentityUnresolved(this.dir, true);
			if (!this.writeMeta(saved, true)) {
				if (differs && !previouslyUnresolved && this.writeMeta(previous, true)) setReleaseIdentityUnresolved(this.dir, false);
				throw new Error("Could not persist the verified worker session identity; refusing idle release. Check the worker archive's writability before retrying.");
			}
			this.meta = saved;

			// No cancellation past dispatch: a lost receipt cannot prove shutdown did not start.
			this.idleShutdownUncertain = true;
			const outcome = await requestGuardedRelease(client, attempt, command);
			if (typeof outcome !== "string") {
				this.idleShutdownUncertain = false;
				if (outcome.reason === "identity") {
					await this.reconcileRefusedReleaseIdentity(client, previous, outcome);
				} else if (!attempt.disturbed && this.dirLock.verifyCurrentOwnership().ok) {
					setReleaseIdentityUnresolved(this.dir, false); // The worker verified the sample before refusing.
				}
				if (outcome.reason === "busy" || this.hasPendingApprovals) throw this.idleReleaseBlocked(RELEASE_REFUSALS[outcome.reason]);
				throw new Error(RELEASE_REFUSALS[outcome.reason]);
			}
			if (outcome === "closed" && canRelease() && client.isProcessConfirmedDead()) {
				let archived = false;
				try {
					const confirmed = validateReleaseIdentity(this.dir, identity);
					if (!confirmed.empty) {
						const committed = withReleaseIdentity(this.dir, saved, confirmed);
						if (this.writeMeta(committed, true)) {
							this.meta = committed;
							setReleaseIdentityUnresolved(this.dir, false);
							archived = true;
						}
					}
				} catch { /* The lease must stay held when the archive cannot be confirmed. */ }
				if (!archived) {
					try { setReleaseIdentityUnresolved(this.dir, true); }
					catch { /* Still retain the lease if the marker cannot be written. */ }
				}
				if (archived && this.dirLock.releaseOwnership()) {
					this.clearTimersAndDetach();
					this.idleShutdownUncertain = false;
					this.activity.setStatus("idle");
					return;
				}
			}
			const pending = this.hasPendingApprovals ? ` An approval is pending; inspect ${this.approvalListCall()} before recovery.` : "";
			const reason = outcome === "closed" ? "The managed process scope drained, but idle release could not commit" : "Could not confirm a clean idle worker shutdown";
			const message = `${reason}; writer ownership was not released.${pending} Inspect ${this.statusCall()}. ${this.recoveryGuidance()}`;
			if (!this.disposed && this.status !== "crashed") {
				this.meta.lastError = message;
				this.activity.setStatus("error");
			}
			throw new Error(message);
		} finally {
			this.idleRelease = undefined;
			this.refreshReportHandoff();
			if (this.backgroundRpcAllowed(client)) {
				if (attempt.resumeSettlement) this.activity.scheduleSettleConfirm(client);
				// Reconciliation owns the stats sample and its retry. A second timer can
				// otherwise supersede that sample while the worker is still answering it.
				if (attempt.resumeCompaction) void this.activity.reconcileAfterCompaction(client);
				else if (this.activity.pendingStatsHydration) this.activity.schedulePendingStatsHydration(client);
			}
		}
	}

	private async reconcileRefusedReleaseIdentity(client: ChristinaRpcClient, previous: WorkerMeta, refusal: ReleaseRefusal): Promise<void> {
		const owns = () => this.client === client && this.dirLock.verifyCurrentOwnership().ok;
		if (!owns()) throw new Error(RELEASE_IDENTITY_UNRESOLVED);
		// Restore the old pointer before a round trip. Neither the rejected sample
		// nor an unrelated new sample may silently become the archived identity.
		setReleaseIdentityUnresolved(this.dir, true);
		this.meta = previous;
		this.writeMeta(previous, true);
		try {
			const state = await client.getState();
			if (!owns() || !client.alive || !refusal.actualIdentity) throw new Error(RELEASE_IDENTITY_UNRESOLVED);
			const actual = validateReleaseIdentity(this.dir, state);
			if (!sameReleaseIdentity(actual, refusal.actualIdentity)) throw new Error(RELEASE_IDENTITY_UNRESOLVED);
			const reconciled = withReleaseIdentity(this.dir, previous, actual);
			if (!this.writeMeta(reconciled, true)) throw new Error(RELEASE_IDENTITY_UNRESOLVED);
			this.meta = reconciled;
			setReleaseIdentityUnresolved(this.dir, false);
		} catch {
			this.meta.lastError = RELEASE_IDENTITY_UNRESOLVED;
			throw new Error(`${RELEASE_REFUSALS.identity}. ${RELEASE_IDENTITY_UNRESOLVED}`);
		}
	}

	/** Wait briefly if startup is still in progress when the user sends a first prompt quickly. */
	private async ensureReadyClient(signal?: AbortSignal): Promise<ChristinaRpcClient> {
		if (this.startupPromise) await waitWithSignal(this.startupPromise, signal);
		signal?.throwIfAborted();
		this.assertAcceptingWork();
		if (!this.client || !this.client.alive) {
			throw new Error(
				`Worker is not running (status: ${this.status}). ` +
				`Inspect via ${this.statusCall()} or call ${this.controlCall("restart")}.`,
			);
		}
		return this.client;
	}

	private askRouteEnabled(): boolean {
		const bridge = this.hooks.askBridge?.();
		return !!bridge && !bridge.signal.aborted;
	}

	/** Reconcile a retained process only after the new foreground has committed.
	 * Never queue work on a detached client, or launch a process to update it. */
	refreshAskAvailability(): void {
		const client = this.client;
		if (!client?.askChannel || !this.backgroundRpcAllowed(client) || client.askAvailable === this.askRouteEnabled()) return;
		const signal = this.generationAbort.signal;
		void this.mutations.run(async () => {
			await this.syncAskRoute(client, signal);
		}, signal).catch(() => { /* Retry at dispatch, not on a timer. */ })
			.finally(() => this.refreshReportHandoff());
	}

	private syncAskRoute(client: ChristinaRpcClient, signal: AbortSignal): Promise<void> | undefined {
		if (!client.askChannel || client.askAvailable === this.askRouteEnabled()) return;
		const writable = () => !signal.aborted && this.backgroundRpcAllowed(client) &&
			!this.navigation && !this.interruption.phase && !this.compaction.pending &&
			!this.activity.checkingCompactionQueue && !this.hasPendingApprovals &&
			this.status !== "waiting_approval" && this.status !== "starting" &&
			this.status !== "crashed" && this.status !== "stalled" && !client.hasOutstandingRemoteCommands();
		if (!writable()) return;
		return syncWorkerAskAvailability(client, () => writable() ? this.askRouteEnabled() : undefined, signal);
	}

	/** A retained RPC process must not keep the previous foreground's cards. */
	revokeQuestions(): void {
		this.activity.revokeQuestions?.(true);
	}

	private advanceGeneration(): number {
		this.reportHandoff = undefined;
		this.revokeQuestions();
		this.relays.disconnect();
		this.navigationReceipts.clear();
		this.generationAbort.abort(new Error("Worker was restarted, reset, or disposed while the operation was waiting."));
		this.generationAbort = new AbortController();
		return ++this.generation;
	}

	private operationSignal(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, this.generationAbort.signal]) : this.generationAbort.signal;
	}

	private assertActive(gen: number, signal?: AbortSignal): void {
		this.assertAcceptingWork(true);
		if (signal?.aborted) throw new Error("Operation aborted.");
		if (this.disposed || gen !== this.generation) {
			throw new Error("Worker was restarted, reset, or disposed while the operation was waiting.");
		}
	}

	async sendInstruction(
		message: string,
		mode: "prompt" | "steer" | "followUp",
		signal?: AbortSignal,
	): Promise<string> {
		this.assertAcceptingWork();
		this.assertNoNavigation();
		const command = message.trim().split(/\s+/, 1)[0];
		if (isReservedReleaseCommand(command)) {
			throw new Error(`Reserved worker command; use christina_worker({ action: "release", workerId: "${this.workerId}" }) instead.`);
		}
		if (command === `/${ASK_AVAILABILITY_COMMAND}`) throw new Error("Reserved worker command for the direct parent Ask route.");
		if (command === `/${ABORT_QUEUE_COMMAND}`) throw new Error(`Reserved worker command; use ${this.controlCall("abort")} instead.`);
		if (command === `/${COMPACT_COMMAND}`) throw new Error(`Reserved worker command; use ${this.controlCall("compact")} instead.`);
		if (command === `/${NAVIGATION_COMMAND}`) {
			throw new Error(`Reserved worker command; use christina_control({ workerId: "${this.workerId}", action: "navigate", targetId }) instead.`);
		}
		const queuedGen = this.generation;
		return this.enqueueInstruction(message, mode, signal, (client, opSignal) => this.prompt.dispatch({
			client, trimmed: message.trim(), mode, signal: opSignal, statusCall: () => this.statusCall(),
			isCurrent: () => !this.disposed && this.client === client && this.generation === queuedGen,
			lateRejection: error => {
				const detail = sanitizeControlText(error instanceof Error ? error.message : String(error), 220);
				this.hooks.onWakeup({
					eventType: "worker_late_prompt_rejection",
					summary: "Worker rejected an unconfirmed prompt. Inspect status before deciding what to do next.",
					workerError: workerText(detail),
					nextActions: [{ tool: "christina_status", args: { workerId: this.workerId } }],
				});
			},
			// A new ordinary prompt supersedes a parked task at its wire ACK,
			// before another queued mutation can write to the newly started run.
			onStarted: () => this.activity.revokeQuestions?.(),
			refreshSession: () => this.activity.refreshSlashIdentity(client),
		}));
	}

	private enqueueInstruction<T>(
		message: string,
		mode: "prompt" | "steer" | "followUp",
		signal: AbortSignal | undefined,
		send: (client: ChristinaRpcClient, signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		this.assertAcceptingWork();
		this.assertNoNavigation();
		this.assertDispatchAllowed();
		const queuedGen = this.generation;
		const operation = this.operationSignal(signal);
		const instruction = { mode, text: message };
		return this.interruption.enqueue(this.mutations, instruction, operation, async (opSignal, markDispatched) => {
			this.assertActive(queuedGen, opSignal);
			if (!message.trim()) throw new Error("Message cannot be empty.");
			const client = await this.ensureReadyClient(opSignal);
			this.assertActive(queuedGen, opSignal);
			const sync = this.syncAskRoute(client, opSignal);
			if (sync) {
				await sync;
				this.assertActive(queuedGen, opSignal);
			}
			if (this.client !== client) throw new Error("Worker changed before dispatch.");
			if (this.hasPendingApprovals || this.status === "waiting_approval") {
				throw new Error(
					`Worker is paused waiting for deletion approval. Use ${this.approvalListCall()} to inspect pending requests before resolving them.`,
				);
			}
			// Do not let a new idle prompt jump ahead of the instructions whose
			// disposition we are still verifying after a failed continuation.
			if (this.activity.checkingCompactionQueue) {
				throw new Error("Checking the worker queue after compaction stopped. Inspect status before dispatching.");
			}
			if (this.activity.compactionQueueWarning) throw new Error(this.activity.compactionQueueWarning);
			if (this.status === "crashed" || this.status === "stalled") {
				throw new Error(
					`Worker is currently ${this.status}. Inspect via ${this.statusCall()} or recover with ${this.controlCall("restart")} first.`,
				);
			}
			if (this.compaction.pending || client.hasOutstandingRemoteCommands()) {
				throw new Error(`A previous worker command has not reached a confirmed terminal response. Do not resend it; inspect ${this.statusCall()} or explicitly restart the worker.`);
			}

			// Both instructions and Ask replies can wait behind a route update or
			// another mutation. The live proof may have changed during that wait.
			this.assertDispatchAllowed();
			this.activity.touchHeartbeat();
			markDispatched();
			return send(client, opSignal);
		}).finally(() => this.refreshReportHandoff());
	}

	private assertNoNavigation(): void {
		if (this.navigation) {
			throw new Error(`Worker navigation is ${this.navigation.phase}; wait for confirmation or explicitly restart before sending, compacting, or navigating again.`);
		}
	}

	private navigationBusy(): boolean {
		return Boolean(this.interruption?.phase) || (this.status !== "idle" && this.status !== "error") || this.hasPendingApprovals ||
			this.activity.settlementPending || this.activity.sawAgentEnd || this.activity.runStartedAt !== undefined ||
			this.activity.activeTools.size > 0;
	}

	private observeNavigationSession(sessionId: unknown): void {
		const client = this.client;
		if (!this.disposed && client?.alive && typeof sessionId === "string" && sessionId) {
			this.navigationReceipts.bind(client, this.generation, sessionId);
		}
	}

	private canReadNavigationReceipts(): boolean {
		return !this.disposed && !this.idleRelease && !this.idleShutdownUncertain && Boolean(this.client?.alive);
	}

	readNavigationReceipt(receiptId: string): NavigationResult | undefined {
		return this.canReadNavigationReceipts() ? this.navigationReceipts.read(receiptId) : undefined;
	}

	async navigate(input: NavigationInput, signal?: AbortSignal): Promise<NavigationResultWithReceipt> {
		this.assertAcceptingWork();
		signal = this.operationSignal(signal);
		const { expectedSessionId: suppliedSessionId, expectedInstanceId: suppliedInstanceId, ...options } = input;
		const expectedSessionId = validateExpectedSessionId(suppliedSessionId);
		const expectedInstanceId = validateExpectedInstanceId(suppliedInstanceId);
		const request = validateNavigationRequest(options);
		const gen = this.generation;
		this.assertActive(gen, signal);
		// Only join an already-started worker. Never create a fresh session to resolve an old entry ID.
		const client = this.startupPromise ? await this.ensureReadyClient(signal) : this.client;
		this.assertActive(gen, signal);
		const refusal = (outcome: "error" | "busy", message: string): NavigationResult => ({
			outcome, message, targetId: request.targetId, sessionId: expectedSessionId,
		});
		if (!client?.alive || this.status === "stalled" || this.status === "crashed") {
			return refusal("error", `Worker is not ready (${this.status}); inspect or restart it before navigating.`);
		}
		if (this.navigation || this.compaction.pending || this.mutations.size || client.hasOutstandingRemoteCommands() || this.navigationBusy()) {
			return refusal("busy", this.navigation
				? `Worker navigation is ${this.navigation.phase}; inspect its state before retrying.`
				: `Worker is ${this.status} with pending activity; wait until idle before navigating.`);
		}

		// Reserve before RPC capability discovery. Calls made while the old branch is visible must not
		// silently queue and later execute on the new branch (especially after a caller times out).
		const op: NavigationDispatch = new NavigationDispatch(
			request,
			expectedSessionId,
			expectedInstanceId,
			() => this.hooks.onStateChange(),
			() => {
				if (this.navigation !== op) return;
				this.navigation = undefined;
				this.hooks.onStateChange();
			},
		);
		this.navigation = op;
		this.navigationGeneration = gen;
		this.hooks.onStateChange();
		try {
			return await this.mutations.run(async () => {
				const [commands, state] = await Promise.all([
					client.getCommands(signal),
					client.sendWithTimeout({ type: "get_state" }, 5_000, signal) as ReturnType<ChristinaRpcClient["getState"]>,
				]);
				this.assertActive(gen, signal);
				if (!client.alive || this.client !== client || this.navigation !== op) {
					throw new Error("Worker changed before navigation could be dispatched.");
				}
				if (!commands.commands?.some((cmd) => cmd.name === NAVIGATION_COMMAND && cmd.source === "extension" &&
					cmd.description === NAVIGATION_CAPABILITY)) {
					throw new Error("Idle-only navigation protocol is unavailable or incompatible; no request was sent. Use an explicit restart to upgrade the worker.");
				}
				this.observeNavigationSession(state.sessionId);
				if (this.navigationBusy() || state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0) {
					const result = refusal("busy", "Worker has active or queued work; navigation did not run.");
					op.finish(result);
					return result;
				}
				if (state.sessionId !== expectedSessionId) {
					throw new Error("Worker session identity changed or is unavailable. No navigation was performed; read the current tree again.");
				}
				if (client.hasOutstandingRemoteCommands()) {
					const result = refusal("busy", "Worker has outstanding RPC commands; navigation did not run.");
					op.finish(result);
					return result;
				}
				this.navigationRun = this.activity.runGeneration;
				return await op.dispatch(client, signal);
			}, signal);
		} catch (error) {
			// Only failures before dispatch get here; the dispatch owns post-write uncertainty.
			const result: NavigationResult = signal.aborted
				? { ...refusal("error", "Navigation was cancelled before dispatch."), outcome: "cancelled" }
				: refusal("error", error instanceof Error ? error.message : String(error));
			op.finish(result);
			return result;
		}
	}

	private async finishNavigation(client: ChristinaRpcClient, op: NavigationDispatch, result: NavigationResult): Promise<void> {
		const late = op.phase === "unknown";
		const receiptId = this.navigationReceipts.record(client, this.generation, result, late);
		try {
			// A terminal 'unknown' receipt means the handler finished but could not attest its
			// final position. It invalidates branch data, unlike a timeout with no receipt at all.
			const refreshBranch = result.outcome === "navigated" || result.outcome === "unknown";
			if (refreshBranch) {
				this.activity.invalidateBranch(client, this.activity.runGeneration === this.navigationRun && !this.navigationBusy());
			}
			if (late && receiptId) {
				// The caller previously received uncertainty. Publish only a reference;
				// the historical draft and summary stay in the scoped receipt store.
				this.hooks.onStateChange();
				const parts: string[] = [];
				if (result.editorText !== undefined) parts.push("draft");
				if (result.summary) parts.push("branch_summary");
				this.hooks.onWakeup({
					eventType: "worker_late_navigation_receipt",
					outcome: result.outcome,
					summary: `Late navigation receipt ${receiptId} received (outcome: ${result.outcome}). Inspect worker status for the result and historical-text references.`,
					nextActions: [
						{ tool: "christina_status", args: { workerId: this.workerId } },
						...parts.map(part => ({
							tool: "christina_status" as const,
							args: { workerId: this.workerId, view: "navigation_receipt", receiptId, part },
						})),
					],
				});
			}
			if (refreshBranch) await this.refreshStateFromRpc(client, { includeStats: true, requireIdle: true });
		} finally {
			const retained = receiptId && this.canReadNavigationReceipts() && this.navigationReceipts.has(receiptId);
			const returned: NavigationResultWithReceipt = retained ? { ...result, receiptId } : result;
			op.finish(returned);
		}
	}

	readAbortReceipt(id: string): string | undefined {
		return this.interruption.readReceipt(id);
	}

	async control(
		action: "abort" | "abort_retry" | "compact" | "restart" | "reset",
		signal?: AbortSignal,
		onAbort?: (result: WorkerAbortResult) => void,
	): Promise<string> {
		if (signal?.aborted) throw new Error("Operation aborted.");
		this.assertAcceptingWork(action === "restart" || action === "reset");

		// Escape hatches (`abort`, `abort_retry`, `restart`, `reset`) bypass any
		// stuck mutation queue item so a wedged prompt/compaction never blocks recovery.
		if (action === "abort") {
			const client = this.client;
			if (!client?.alive) {
				throw new Error(`Worker is not running (status: ${this.status}).`);
			}
			// Navigation owns its own mutation fence. A branch-summary abort has
			// no corresponding agent turn and cannot certify a branch change.
			if (this.navigation) {
				if (this.activity.runStartedAt !== undefined) this.activity.abortRequested = true;
				const caveat = ` Abort is best effort during tree navigation; it does not confirm the branch change was cancelled. Inspect ${this.statusCall()} and the current tree.`;
				try {
					await this.trackRequest(() => client.abort());
					return `Abort acknowledged by the worker.${caveat}`;
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					if (/timed out/i.test(detail) && client.alive) return `Timed out waiting for abort acknowledgement.${caveat}`;
					if (client === this.client) this.activity.abortRequested = false;
					throw new Error(`Failed to confirm abort delivery: ${detail}${caveat}`);
				}
			}

			const generation = this.generation;
			const sessionId = this.meta.sessionId;
			const current = () => !this.disposed && this.client === client && this.generation === generation &&
				this.meta.sessionId === sessionId;
			if (this.activity.runStartedAt !== undefined) this.activity.abortRequested = true;
			const result = await this.trackRequest(() => {
				const work = this.interruption.interrupt(client, sessionId, current);
				this.hooks.onStateChange();
				return work;
			});
			if (current()) {
				if (result.queueCleared) {
					// An already parked worker will not emit a second settlement on abort.
					this.revokeQuestions();
					this.prompt.takeQueueWarning(client);
					if (this.activity.compactionQueueWarning || this.activity.checkingCompactionQueue) {
						this.activity.confirmQueueWithdrawal();
					}
					this.activity.scheduleSettleConfirm(client);
				}
				this.hooks.onStateChange();
			}
			onAbort?.(result);
			return result.message;
		}
		if (action === "abort_retry") {
			const client = this.client;
			if (!client?.alive) {
				throw new Error(`Worker is not running (status: ${this.status}).`);
			}
			await this.trackRequest(() => client.abortRetry());
			return "Abort-retry signal sent to the worker.";
		}

		if (action === "restart") return this.runWithBarrier(async () => {
			this.assertAcceptingWork(true);
			this.assertRecoveryAllowed();
			if (releaseIdentityUnresolved(this.dir)) throw new Error(`${RELEASE_IDENTITY_UNRESOLVED} ${this.recoveryGuidance()}`);
			// From the first teardown action, report the real recovery result rather than caller cancellation.
			// Deliberate teardown detaches the old exit listener. Report that pipe's
			// last observation here, even when the replacement fails to start.
			const warning = this.prompt.takeQueueWarning(this.client);
			const gen = this.advanceGeneration();
			try {
				if (!await this.spawnProcess(gen)) throw new Error("Worker changed before restart could be confirmed.");
			} catch (error) {
				if (!warning) throw error;
				throw new Error((error instanceof Error ? error.message : String(error)) + warning, { cause: error });
			}
			return `Worker restarted and ${this.resumedSession ? "resumed" : "started without a saved transcript for"} session ${this.meta.sessionId} (status: ${this.status}).` + warning;
		}, signal);

		if (action === "reset") {
			return this.runWithBarrier(async () => {
				this.assertAcceptingWork(true);
				this.assertRecoveryAllowed();
				const lock = this.acquireOwnership();
				if (!lock.ok) {
					const holderDesc = lock.holderPid ? ` (PID ${lock.holderPid})` : "";
					throw new Error(
						`Another active Pi session${holderDesc} owns this worker directory; refusing reset.`,
					);
				}
				const identityConflict = checkExistingSessionIdentityConflict(this.dir, this.ephemeral, this.cwd, this.mainSessionFile);
				if (identityConflict) {
					if (!this.hasLiveProcess()) this.dirLock.releaseOwnership();
					throw new Error(identityConflict);
				}
				// Only a committed reset may revoke questions, relays and navigation receipts.
				const gen = this.advanceGeneration();
				const stopped = await this.cleanupClient(false);
				this.assertActive(gen);
				if (!stopped) {
					throw new Error(
						"Previous worker process did not exit cleanly; refusing reset to protect the active transcript.",
					);
				}
				const stillOwned = this.dirLock.verifyCurrentOwnership();
				if (!stillOwned.ok) {
					const holderDesc = stillOwned.holderPid ? ` (PID ${stillOwned.holderPid})` : "";
					throw new Error(
						`Worker directory ownership was lost to another Pi session${holderDesc}; refusing reset.`,
					);
				}
				try {
					for (const entry of fs.readdirSync(this.dir)) {
						if (entry === WORKER_LEASE_DIR || entry === WORKER_SLOT_FILE) continue;
						fs.rmSync(path.join(this.dir, entry), { recursive: true, force: true });
					}
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
						throw new Error(
							`Failed to clear previous worker directory (${this.dir}): ${(error as Error).message}`,
						);
					}
				}
				this.assertActive(gen);
				this.sessionIdentityConflict = undefined;
				this.activity.recentItems = [];
				this.activity.finalOutput = "";
				this.activity.lastMessages = undefined;
				this.lastStderr = undefined;
				this.activity.contextTokens = 0;
				this.activity.turns = 0;
				// Late local writes still belong to the old session, including their
				// audit records. They cannot repopulate this session's new broker.
				this.approvals = new WorkerApprovalBroker();
				this.relays = new WorkerRelayApprovals();
				const launchDefaults = this.meta.launchDefaults ?? this.creationDefaults();
				this.meta = {
					sessionId: randomUUID(),
					launchDefaults,
					cwd: this.cwd,
					mainSessionFile: this.mainSessionFile,
					model: launchDefaults.modelOverride ?? this.config.model ?? this.inheritModel,
					thinking: launchDefaults.thinkingOverride ?? this.config.thinking ?? this.inheritThinking,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				};
				if (!this.writeMeta(this.meta, true)) throw new Error("Could not persist the fresh worker identity after reset.");
				this.compaction.clearLastOutcome();
				if (!await this.spawnProcess(gen)) throw new Error("Worker changed before the reset startup could be confirmed.");
				return `Worker history reset; started fresh session ${this.meta.sessionId} (status: ${this.status}).`;
			}, signal);
		}

		if (action === "compact") return this.compact(this.operationSignal(signal));

		throw new Error(`Unknown control action: ${String(action)}`);
	}

	private async compact(signal: AbortSignal): Promise<string> {
		this.assertNoNavigation();
		const unknown = () => new Error(
			`Worker compaction outcome is unknown. Do not retry or send new work; inspect ${this.statusCall()} or explicitly recover with ${this.controlCall("restart")}.`,
		);
		const requireIdle = (client?: ChristinaRpcClient) => {
			if (this.compaction.pending) throw unknown();
			if (client?.hasOutstandingRemoteCommands() || this.navigationBusy()) {
				throw new Error("Worker has pending work; wait for it to settle before attempting idle-only compaction.");
			}
		};
		requireIdle();
		const gen = this.generation;
		return this.mutations.run(async () => {
			this.assertActive(gen, signal);
			const client = await this.ensureReadyClient(signal);
			requireIdle(client);
			const commands = await client.getCommands(signal);
			this.assertActive(gen, signal);
			requireIdle(client);
			if (!commands.commands?.some(command => command.name === COMPACT_COMMAND && command.source === "extension")) {
				throw new Error("Idle-only compaction helper is unavailable; refusing raw RPC compaction.");
			}
			this.activity.touchHeartbeat();
			let stats: Promise<void> | undefined;
			const result = await this.compaction.dispatch(client, unknown, signal, () => {
				// The earlier compaction_end observation could not hydrate while the
				// prompt was unacknowledged. Re-read even if the caller detached.
				if (gen === this.generation && this.backgroundRpcAllowed(client)) {
					stats = this.refreshStateFromRpc(client, { requireIdle: true }).catch(() => undefined);
				}
			});
			if (result === "busy") throw new Error("Worker became busy; compaction did not run.");
			if (result !== "ok") throw new Error(result.slice(4) || "Worker compaction failed.");
			// Cancellation can stop waiting for stats, not undo confirmed compaction.
			if (stats) await waitWithSignal(stats, signal).catch(() => undefined);
			return "Worker context compaction completed.";
		}, signal);
	}

	listApprovals(): PendingWorkerApproval[] {
		return [...this.approvals.list(), ...this.relays.broker.list()];
	}

	listApprovalDeliveries() {
		return [...this.approvals.listDeliveries(), ...this.relays.broker.listDeliveries()];
	}

	readApprovalDetail(requestId: string, signal?: AbortSignal): WorkerApprovalDetail | undefined {
		const client = this.client;
		const relayed = isRelayApprovalId(requestId);
		const broker = relayed ? this.relays.broker : this.approvals;
		const generation = this.generation;
		const isCurrent = () => !signal?.aborted && !this.disposed && !this.startupPromise && !this.idleRelease &&
			client?.alive && this.client === client && this.generation === generation &&
			(relayed ? this.relays.broker === broker && this.relays.isCurrent(client) : this.approvals === broker);
		if (!isCurrent()) return;
		const detail = broker.readDetail(requestId);
		return detail && {
			...detail,
			isCurrent: () => Boolean(isCurrent() && detail.isCurrent?.()),
			recordDelivery: (offset, end) => Boolean(isCurrent() && detail.recordDelivery(offset, end)),
		};
	}

	/** The foreground tool must prove complete delivery for both approval and denial. */
	decideInspectedApproval(
		requestId: string,
		decision: DeleteApprovalDecision["decision"],
		reason: string,
		signal?: AbortSignal,
	): Promise<SubmittedWorkerApproval> {
		return this.submitApproval(requestId, decision, reason, signal, true);
	}

	decideApproval(
		requestId: string,
		decision: DeleteApprovalDecision["decision"],
		reason: string,
		signal?: AbortSignal,
	): Promise<SubmittedWorkerApproval> {
		return this.submitApproval(requestId, decision, reason, signal, false);
	}

	private async submitApproval(
		requestId: string,
		decision: DeleteApprovalDecision["decision"],
		reason: string,
		signal: AbortSignal | undefined,
		requireCompleteDetails: boolean,
	): Promise<SubmittedWorkerApproval> {
		this.assertAcceptingWork();
		const client = this.client;
		// No worker heartbeat or settlement belongs to a child decision, even
		// if another worker prompt started while the RPC write was outstanding.
		if (isRelayApprovalId(requestId)) {
			if (!requireCompleteDetails) throw new Error("Relayed requests require foreground inspection via christina_approval.");
			const ready = !this.startupPromise && this.relays.isCurrent(client);
			return this.relays.broker.decide(requestId, decision, reason, ready, signal, true);
		}
		const generation = this.generation;
		const isCurrent = () => !this.disposed && this.client === client && this.generation === generation;
		try {
			const ready = client?.alive && (!requireCompleteDetails || !this.startupPromise);
			const submitted = await this.approvals.decide(requestId, decision, reason, Boolean(ready), signal, requireCompleteDetails);
			if (isCurrent()) this.activity.touchHeartbeat();
			return submitted;
		} finally {
			if (isCurrent() && this.status === "waiting_approval" && this.approvals.size === 0) {
				this.activity.setStatus(client?.alive ? "running" : "crashed");
				if (client?.alive) this.activity.scheduleSettleConfirm(client);
			}
		}
	}

	fetchTree(signal?: AbortSignal): Promise<VerifiedTree> {
		return this.readInspection(client => fetchVerifiedTree(client, signal), signal);
	}

	fetchInspectionPage(query: InspectionQuery, signal?: AbortSignal): Promise<InspectionResult> {
		return this.readInspection(async client => {
			if (client.getInspectionPage === undefined) return inspectSnapshot(query, await fetchVerifiedTree(client, signal));
			return client.getInspectionPage(query, signal);
		}, signal);
	}

	/** Both paths hold the same lease and recheck generation and ownership
	 * before binding navigation receipts to the observed session. */
	private readInspection<T extends { sessionId: string }>(
		read: (client: ChristinaRpcClient) => Promise<T>, signal?: AbortSignal,
	): Promise<T> {
		return this.trackRequest(async () => {
			const gen = this.generation;
			this.assertActive(gen, signal);
			const client = await this.ensureReadyClient(signal);
			this.assertActive(gen, signal);
			const tree = await read(client);
			this.assertActive(gen, signal);
			if (this.client !== client || !client.alive) {
				throw new Error("Worker changed while reading the tree. Read the current tree again.");
			}
			this.observeNavigationSession(tree.sessionId);
			return tree;
		});
	}

	async fetchMessages(): Promise<unknown[]> {
		return this.trackRequest(async () => {
			const res = await (await this.ensureReadyClient()).getMessages();
			return Array.isArray(res.messages) ? res.messages : [];
		});
	}

	getSnapshot(): WorkerSnapshot {
		const now = Date.now();
		const lateNavigation = this.canReadNavigationReceipts() ? this.navigationReceipts.latestLate() : undefined;
		const interruption = this.interruption?.phase;
		return {
			// Do not overwrite the real activity/approval state just to display a fence.
			status: interruption && this.status === "idle" ? (interruption === "pending" ? "running" : "stalled") : this.status,
			...(interruption ? { interruption } : {}),
			navigation: this.navigation?.phase,
			compaction: this.compaction.snapshot(),
			// The durable fence also blocks reopening before a cold start changes status.
			...(releaseIdentityUnresolved(this.dir) ? { archiveRecoveryBlocked: true as const } : {}),
			lateNavigation,
			alive: Boolean(this.client?.alive),
			physicalAlive: this.hasLiveProcess(),
			...(this.idleShutdownUncertain ? { shutdownUncertain: true } : {}),
			sessionId: this.meta.sessionId,
			cwd: this.meta.cwd,
			model: this.meta.model,
			thinking: this.meta.thinking,
			contextTokens: this.activity.contextTokens,
			contextWindow: this.activity.contextWindow,
			turns: this.activity.turns,
			activeTool: this.activity.getActiveToolSummary(),
			runStartedAt: this.activity.runStartedAt,
			lastActivityAt: this.activity.lastActivityAt,
			silenceSeconds: Math.max(0, Math.round((now - this.activity.lastActivityAt) / 1000)),
			stallTimeoutSeconds: this.config.stallTimeoutSeconds,
			retryAttempt: this.activity.retryAttempt,
			retryReason: this.activity.retryReason,
			lastError: this.activity.compactionQueueWarning ?? this.meta.lastError,
			lastStderr: this.lastStderr,
			finalOutput: this.activity.finalOutput,
			recentItems: [...this.activity.recentItems],
			pendingApprovals: this.listApprovals(),
		};
	}

	/** A broken RPC connection does not imply its OS process exited. */
	hasLiveProcess(): boolean {
		return [this.client, this.startingClient, this.retiringClient].some((client) =>
			client !== undefined && !client.isProcessConfirmedDead());
	}

	isCleanupCompleted(): boolean {
		return this.cleanupCompleted;
	}

	onCleanupComplete(listener: () => void): void {
		if (this.cleanupCompleted) {
			listener();
			return;
		}
		this.cleanupListeners.add(listener);
	}

	private markCleanupCompleted(): void {
		if (this.cleanupCompleted) return;
		this.cleanupCompleted = true;
		for (const listener of [...this.cleanupListeners]) {
			try {
				listener();
			} catch {
				// Ignore listener errors.
			}
		}
		this.cleanupListeners.clear();
	}

	private finishDisposal(preserveEphemeralDir: boolean): void {
		if (!this.dirLock.releaseOwnership()) return;
		if (this.ownsRoster) {
			// A failed lease publication remains retryable. Do not advertise cleanup
			// or retire the archive before every lease owned by this store is closed.
			if (this.roster?.close() === false) return;
			if (this.ephemeral && !preserveEphemeralDir) {
				cleanupPreservedEphemeralWorkerDir(this.storageKey, this.launchCwd);
			}
		}
		this.markCleanupCompleted();
	}

	dispose(sync = false, options?: { preserveEphemeralDir?: boolean }): void {
		if (!sync) {
			void this.disposeAsync(options);
			return;
		}
		if (this.cleanupCompleted) return;
		this.syncDisposed = true;
		this.disposed = true;
		this.advanceGeneration();
		const preserve = Boolean(options?.preserveEphemeralDir);
		if (this.cleanupClientSync()) this.finishDisposal(preserve);
		if (!this.cleanupCompleted) this.scheduleDeferredDisposalFinalizer(preserve);
	}

	private scheduleDeferredDisposalFinalizer(preserveEphemeralDir: boolean): void {
		if (this.deferredFinalizerStarted) return;
		this.deferredFinalizerStarted = true;
		const retiring = this.retiringClient;
		let pollTimer: ReturnType<typeof setInterval> | undefined;
		let detachExit: (() => void) | undefined;

		const tryFinalize = () => {
			if (retiring && !retiring.isProcessConfirmedDead()) return;
			if (retiring) this.retireStoppedClient(retiring);
			this.finishDisposal(preserveEphemeralDir);
			if (!this.cleanupCompleted) return;
			if (pollTimer) clearInterval(pollTimer);
			detachExit?.();
		};

		detachExit = retiring?.onProcessExit(tryFinalize);
		pollTimer = setInterval(tryFinalize, 1_000);
		pollTimer.unref?.();
		tryFinalize();
	}

	disposeAsync(options?: { preserveEphemeralDir?: boolean }): Promise<void> {
		return this.disposal ??= this.performDisposal(Boolean(options?.preserveEphemeralDir));
	}

	private async performDisposal(preserve: boolean): Promise<void> {
		const client = preserve && !this.disposed ? this.client : undefined;
		if (!this.disposed) {
			this.disposed = true;
			this.advanceGeneration();
		}
		if (this.syncDisposed || this.cleanupCompleted) return;
		if (client?.alive && !this.idleRelease && !this.idleShutdownUncertain) {
			// Ordinary background probes stop at disposal. Read only identity once,
			// while this client and its lease are still available, with a bounded wait.
			try {
				const state = await client.sendWithTimeout({ type: "get_state" }, 1_000) as Record<string, unknown>;
				if (!this.syncDisposed && this.client === client && client.alive) this.refreshIdentity(state, false);
			} catch { /* Keep the last verified identity. */ }
			if (this.syncDisposed || this.cleanupCompleted) return;
		}
		const stopped = await this.cleanupClient(false);
		if (this.syncDisposed || this.cleanupCompleted) return;
		if (stopped) this.finishDisposal(preserve);
		if (!this.cleanupCompleted) this.scheduleDeferredDisposalFinalizer(preserve);
	}
}
