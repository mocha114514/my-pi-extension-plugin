/**
 * Minimal JSONL-RPC subprocess client for the symbiotic christina worker.
 *
 * Spawns `pi --mode rpc` with full extension/MCP discovery enabled (unlike the
 * subagent plugin's restricted sandbox), passing an env marker so christina-mode
 * itself stays inactive inside the worker. Handles UTF-8 chunk boundaries,
 * EPIPE safety, UI request retention, and Windows/Unix process-tree cleanup.
 */

import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { launchChristinaProcess, type ChristinaProcessContainment } from "./process/containment.ts";
import { launchWindowsChristinaProcess } from "./process/windows/launcher.ts";
import type { WindowsSupervisor } from "./windows-supervisor-cache.ts";
import { RadiusReceiver } from "../subagent/radius.ts";
import { askChildEnv, readAskChannel } from "../shared/ask.ts";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { GUARD_NOTICE, GUARD_TOKEN_ENV, WorkerGuardChannel } from "./worker/guard-channel.ts";
import { SUPPLEMENT_ACCEPTED, SUPPLEMENT_PREFIX } from "./worker/report-channel.ts";
import { ReportDispatch, type DeliveryCheck, type ReportDispatchOwner } from "./worker/reports/dispatch.ts";
import { HANDOFF_COMMAND, reportLaunchKey, REPORT_ENV, REPORT_NOTICE, REPORT_PROMPT, type ReportAnswer } from "./worker/reports/protocol.ts";
import { AbortQueueChannel } from "./worker/task-queue/withdrawal.ts";
import { waitWithSignal } from "./worker/control/queue.ts";
import { inspectPiRuntime } from "./worker/launch/pi-runtime.ts";
import { parseTreeChannel, readTreeChannel, TREE_CHANNEL_PREFIX, TreeInspectionError, type TreeChannel, type VerifiedTree } from "./worker/navigation/tree-protocol.ts";
import { PAGE_OFFER, requestPage, verifyOffer, type PageBinding } from "./worker/navigation/page-transport.ts";
import {
	checkInspectionQuery, inspectSnapshot, reviewInspection, type InspectionQuery, type InspectionResult,
} from "./tool-pages/inspection.ts";
import { ChristinaToolError } from "./protocol.ts";

type BoundTreeChannel = { capability: TreeChannel; proc: ChildProcess | null; pages?: PageBinding };

function anchorAgentDir(raw: string): string {
	const home = homedir();
	let expanded = raw;
	if (expanded === "~") expanded = home;
	else if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
		expanded = path.join(home, expanded.slice(2));
	}
	return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(process.cwd(), expanded);
}

export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

type LatePromptRejection = (error: Error) => void;
type LatePromptSuccess = (data: unknown) => void;

interface RemoteCommand {
	command: string;
	/** Ordinary dispatch supplies streamingBehavior. Internal control prompts do not. */
	instruction: boolean;
	onLatePromptRejection?: LatePromptRejection;
	onLatePromptSuccess?: LatePromptSuccess;
	onPromptAcknowledged?: (data: unknown) => void;
}

interface PendingRequest {
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
}

// An unknown command is treated as a mutation. Read probes must not fence a worker
// after timing out because they cannot change its session or queue.
const READ_ONLY_COMMANDS = new Set([
	"get_state", "get_tree", "get_entries", "get_messages", "get_session_stats", "get_commands",
]);
const UI_WRITE_TIMEOUT_MS = 5_000;
const MAX_STDERR_CHUNK_CHARS = 4_096;
const PROCESS_DRAIN_RECHECK_MS = 1_000;

interface ProcessDrainWatch {
	containment: ChristinaProcessContainment;
	stopping: boolean;
	notified: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

export class RpcDeliveryUnknownError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "RpcDeliveryUnknownError";
	}
}

export type RpcUIResponse = { value: string } | { cancelled: true };
/** True confirms the local stdin write only. Pi does not acknowledge UI responses. */
export type RpcUIResponder = (response: RpcUIResponse) => Promise<boolean>;
export type RpcUIRequestHandler = (request: Record<string, unknown>, respond: RpcUIResponder) => boolean;

let testPiEntry: string | undefined;

/** Override only the subprocess executable entry, never foreground CLI identity. */
export function setChristinaPiEntryForTest(entry: string): () => void {
	const previous = testPiEntry;
	testPiEntry = path.resolve(entry);
	return () => { testPiEntry = previous; };
}

/** Invoke the writer directly so containment publishes the Pi PID, never a shell/shim PID. */
export function getPiInvocation(extraArgs: string[]): { command: string; args: string[] } {
	if (testPiEntry) return { command: process.execPath, args: [testPiEntry, ...extraArgs] };
	const runtime = inspectPiRuntime();
	if (!runtime.launch) throw new Error(runtime.diagnostic);
	return { command: runtime.launch.command, args: [...runtime.launch.args, ...extraArgs] };
}

// Keep the cache and its filesystem work off the synchronous containment API.
// In particular, late completion of this promise can only publish a build,
// never launch a worker. An abandoned waiter must also give back its pin.
async function prepareSupervisor(signal: AbortSignal): Promise<WindowsSupervisor | undefined> {
	const work = (async () => {
		const { prepareWindowsSupervisor } = await import("./windows-supervisor-cache.ts");
		const { christinaModeRoot } = await import("./paths.ts");
		return prepareWindowsSupervisor(christinaModeRoot(), signal);
	})();
	try {
		return await waitWithSignal(work, signal);
	} catch {
		if (signal.aborted) {
			void work.then(lease => lease.release(), () => {});
			throw signal.reason;
		}
		// Local compiler/lock timeouts are cache failures. Only the caller owns
		// the overall deadline, which it checks again immediately before spawn.
		return undefined;
	}
}

export class ChristinaRpcClient {
	private proc: ChildProcess | null = null;
	private buffer = "";
	private stdoutDecoder = new StringDecoder("utf-8");
	private stderrDecoder = new StringDecoder("utf-8");
	private nextId = 0;
	private pending = new Map<string, PendingRequest>();
	private remoteCommands = new Map<string, RemoteCommand>();
	readonly abortQueue = new AbortQueueChannel();
	readonly askChannel?: string;
	/** Last direct-parent availability applied to this live worker. */
	askAvailable: boolean;
	private listeners = new Set<(event: RpcEvent) => void>();
	onRadiusPayg?: () => void;
	onWorkerSupplement?: (sessionId: string, message: string) => boolean;
	onWorkerRebind?: () => void;
	private radius?: RadiusReceiver;
	private guardChannel?: WorkerGuardChannel;
	private approvalRequired = false;
	private treeChannel?: BoundTreeChannel;
	private reports?: ReportDispatch;
	private treeOffer?: { proc: ChildProcess | null; pending?: string };
	private exitListeners = new Set<(code: number | null) => void>();
	private processExitListeners = new Set<() => void>();
	private uiRequestHandler: RpcUIRequestHandler | undefined;
	private seenUIRequests = new Set<string>();
	private stderrTail: string[] = [];
	private processExited = false;
	private stopPromise: Promise<void> | undefined;
	private containment: ChristinaProcessContainment | undefined;
	private processDrainWatch?: ProcessDrainWatch;
	private writerPid: number | undefined;
	private writerReleased = false;
	private preparing?: AbortController;

	alive = false;
	private readonly cwd: string;
	private readonly args: string[];
	private readonly env?: Record<string, string>;

	constructor(cwd: string, args: string[], env?: Record<string, string>) {
		this.cwd = cwd;
		this.args = args;
		this.env = env;
		this.askChannel = env && readAskChannel(env);
		this.askAvailable = !!this.askChannel;
	}

	get guardAdmission() { return this.guardChannel?.admission; }

	setApprovalRequired(required: boolean): void {
		this.approvalRequired = required;
		this.guardChannel?.setApprovalRequired(required);
	}

	onEvent(listener: (event: RpcEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onExit(listener: (code: number | null) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	/** Fires when the guardian exits and the managed Job/group is confirmed drained. */
	onProcessExit(listener: () => void): () => void {
		this.processExitListeners.add(listener);
		const watch = this.processDrainWatch;
		if (watch) this.scheduleProcessDrainCheck(watch);
		return () => {
			this.processExitListeners.delete(listener);
			const current = this.processDrainWatch;
			if (current && this.processExitListeners.size === 0) this.cancelProcessDrainCheck(current);
		};
	}

	onUIRequest(handler: RpcUIRequestHandler): () => void {
		this.uiRequestHandler = handler;
		return () => {
			if (this.uiRequestHandler === handler) this.uiRequestHandler = undefined;
		};
	}

	stderrText(): string {
		return this.stderrTail.join("\n");
	}

	pid(): number | undefined {
		return this.writerPid;
	}

	hasExited(): boolean {
		const proc = this.proc;
		return this.processExited || !proc || proc.exitCode !== null || proc.signalCode !== null;
	}

	/** In-memory drain evidence; the cross-host lease still records only the Pi writer PID. */
	isProcessConfirmedDead(): boolean {
		try {
			return this.containment?.confirmed() ?? true;
		} catch {
			return false;
		}
	}

	private cancelProcessDrainCheck(watch: ProcessDrainWatch): void {
		if (watch.timer) clearTimeout(watch.timer);
		watch.timer = undefined;
	}

	private isCurrentProcessDrain(watch: ProcessDrainWatch): boolean {
		return this.processDrainWatch === watch && this.containment === watch.containment;
	}

	private notifyProcessDrainIfConfirmed(watch: ProcessDrainWatch): boolean {
		// Let buffered stdout deliver terminal evidence before observers retire
		// attempts. A confirmed drain does not imply that the pipe is empty yet.
		if (!this.isCurrentProcessDrain(watch) || this.alive || watch.notified || !this.isProcessConfirmedDead()) return false;
		watch.notified = true;
		this.cancelProcessDrainCheck(watch);
		this.remoteCommands.clear();
		const listeners = [...this.processExitListeners];
		this.processExitListeners.clear();
		for (const listener of listeners) {
			try { listener(); }
			catch { /* One listener cannot prevent the others from observing the drain. */ }
		}
		return true;
	}

	private scheduleProcessDrainCheck(watch: ProcessDrainWatch): void {
		if (!this.isCurrentProcessDrain(watch) || watch.stopping || watch.notified || watch.timer || !this.processExitListeners.size) return;
		watch.timer = setTimeout(() => {
			watch.timer = undefined;
			if (!this.notifyProcessDrainIfConfirmed(watch)) this.scheduleProcessDrainCheck(watch);
		}, PROCESS_DRAIN_RECHECK_MS);
		watch.timer.unref?.();
	}

	private beginProcessDrain(containment: ChristinaProcessContainment): void {
		// A proven failed EXE creation may yet be replaced by PowerShell. Do
		// not consume the client's drain listeners on this intermediate event.
		if (this.containment !== containment || this.preparing) return;
		const existing = this.processDrainWatch;
		if (existing) {
			if (!this.notifyProcessDrainIfConfirmed(existing)) this.scheduleProcessDrainCheck(existing);
			return;
		}
		const watch: ProcessDrainWatch = { containment, stopping: false, notified: false };
		this.processDrainWatch = watch;
		if (this.isProcessConfirmedDead()) {
			this.notifyProcessDrainIfConfirmed(watch);
			return;
		}
		watch.stopping = true;
		void this.stopAfterGuardianExit(watch);
	}

	private async stopAfterGuardianExit(watch: ProcessDrainWatch): Promise<void> {
		// One bounded containment stop is enough. If evidence is still unavailable,
		// only recheck confirmation; never repeat signals or infer drain from time.
		try {
			await watch.containment.stop();
		} catch (error) {
			if (this.isCurrentProcessDrain(watch)) this.recordContainmentError(error);
		} finally {
			watch.stopping = false;
			if (!this.notifyProcessDrainIfConfirmed(watch)) this.scheduleProcessDrainCheck(watch);
		}
	}

	async start(onSpawn?: (pid: number) => void, signal?: AbortSignal): Promise<void> {
		const invocation = getPiInvocation(this.args);
		// Only a channel explicitly issued to this RPC instance can cross the hop.
		const spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...this.env, ...askChildEnv(this.askChannel) };
		if (spawnEnv.PI_CODING_AGENT_DIR) {
			spawnEnv.PI_CODING_AGENT_DIR = anchorAgentDir(spawnEnv.PI_CODING_AGENT_DIR);
		}
		if (this.preparing || this.alive || !this.hasExited() || !this.isProcessConfirmedDead()) throw new Error("Previous christina containment is still active.");
		delete spawnEnv[GUARD_TOKEN_ENV];
		if (this.env?.[REPORT_ENV] !== "1") delete spawnEnv[REPORT_ENV];
		this.guardChannel = this.env?.[DELETE_GUARD_CHILD_ENV] === "1" ? new WorkerGuardChannel() : undefined;
		this.guardChannel?.setApprovalRequired(this.approvalRequired);
		this.radius = this.guardChannel && new RadiusReceiver(this.guardChannel.token);
		if (this.guardChannel) spawnEnv[GUARD_TOKEN_ENV] = this.guardChannel.token;
		const previousWatch = this.processDrainWatch;
		if (previousWatch) {
			this.notifyProcessDrainIfConfirmed(previousWatch);
			if (this.processDrainWatch !== previousWatch) throw new Error("Christina containment changed while starting.");
			this.cancelProcessDrainCheck(previousWatch);
			this.processDrainWatch = undefined;
		}
		const spec = { ...invocation, cwd: this.cwd, env: spawnEnv };
		let containment: ChristinaProcessContainment | undefined;
		try {
			if (process.platform === "win32") {
				const pending = this.preparing = new AbortController();
				const deadline = performance.now() + 15_000;
				const timer = setTimeout(() => pending.abort(new Error("Windows supervisor preparation timed out.")), 15_000);
				const active = signal ? AbortSignal.any([signal, pending.signal]) : pending.signal;
				const checkStart = () => {
					active.throwIfAborted();
					if (performance.now() >= deadline) throw new Error("Windows supervisor preparation timed out.");
				};
				let version: WindowsSupervisor | undefined;
				try {
					checkStart();
					version = await prepareSupervisor(active);
					for (;;) {
						checkStart();
						const direct = version !== undefined;
						const attempt = launchWindowsChristinaProcess(spec, version, checkStart);
						version = undefined; // The attempt owns this version until exit.
						containment = attempt;
						// Install the owner and all event observers before yielding, even
						// when the runtime has not returned a PID yet.
						this.adoptProcess(attempt);
						const result = attempt.creation ? await waitWithSignal(attempt.creation, active) : "created";
						checkStart();
						if (result === "created") break;
						if (!direct || result !== "retry") throw new Error("Windows supervisor creation was not confirmed.");
					}
				} finally {
					clearTimeout(timer);
					this.preparing = undefined;
					version?.release();
					if (containment && this.processExited) this.beginProcessDrain(containment);
				}
			} else {
				containment = launchChristinaProcess(spec);
				this.adoptProcess(containment);
			}
			const { proc } = containment;
			// Publish only the PID that will execute Pi while its containment
			// gate is closed. The Pi lease preload still checks the record at exec.
			this.writerPid = await containment.waitForWriter();
			if (process.platform === "win32") signal?.throwIfAborted();
			onSpawn?.(this.writerPid);
			proc.stdout?.on("data", (chunk: Buffer) => {
				if (this.proc === proc && this.alive) this.handleData(this.stdoutDecoder.write(chunk));
			});
			// Publishing the lease can synchronously abort the operation.
			if (process.platform === "win32") signal?.throwIfAborted();
			containment.authorizeWriter();
			this.writerReleased = true;
			this.alive = true;
			// Keep the transport referenced until the RPC loop answers.
			const deadline = Date.now() + 60_000;
			for (;;) {
				try {
					await this.sendWithTimeout({ type: "get_state" }, 5_000);
					break;
				} catch (error) {
					if (!this.alive) {
						throw new Error(`Worker RPC process exited during startup. ${this.stderrText()}`.trim());
					}
					if (Date.now() > deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			// Pi binds extensions before accepting RPC. A missing proof at this
			// boundary is not a transient startup timeout and must not be retried.
			if (this.guardChannel && !this.guardChannel.ready) {
				throw new Error("Worker did not confirm the managed deletion approval chain.");
			}
		} catch (error) {
			// Clean up this exact launch, including a throwing PID publisher or
			// cancellation before authorization. Preserve the original failure.
			if (!containment) throw error;
			const { proc } = containment;
			await containment.stop().catch(cleanupError => {
				if (this.proc === proc) this.recordContainmentError(cleanupError);
			});
			if (this.proc === proc) this.handleClose(null);
			throw error;
		} finally {
			// Unref child streams once started (or failed) so an idle resident
			// worker never holds the parent's event loop open on exit.
			if (containment) {
				const { proc } = containment;
				proc.unref();
				for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
					(stream as unknown as { unref?: () => void } | null)?.unref?.();
				}
			}
		}
	}

	private adoptProcess(containment: ChristinaProcessContainment): void {
		this.reports?.invalidate();
		this.reports = undefined;
		this.proc = containment.proc;
		this.containment = containment;
		this.buffer = "";
		this.stdoutDecoder = new StringDecoder("utf-8");
		this.stderrDecoder = new StringDecoder("utf-8");
		this.stderrTail = [];
		this.remoteCommands.clear();
		this.writerPid = undefined;
		this.writerReleased = false;
		this.processExited = false;
		this.stopPromise = undefined;
		this.watchProcess(containment);
	}

	private watchProcess(containment: ChristinaProcessContainment): void {
		const { proc } = containment;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		let exit: { helperCode: number | null } | undefined;
		const finish = (helperCode: number | null) => {
			if (this.proc !== proc) return;
			this.processExited = true;
			if (drainTimer) clearTimeout(drainTimer);
			drainTimer = undefined;
			if (this.alive) this.handleClose(this.writerExitCode(containment, exit ? exit.helperCode : helperCode));
			if (this.proc === proc) this.disposePipes(proc);
			this.beginProcessDrain(containment);
		};

		proc.stderr?.on("data", (chunk: Buffer) => {
			if (this.proc === proc) this.recordDiagnostic(this.stderrDecoder.write(chunk));
		});
		proc.stdin?.on("error", () => {
			if (this.proc === proc && this.alive && !this.hasExited()) this.handleClose(null);
		});
		proc.on("error", (error) => {
			if (this.proc !== proc) return;
			this.recordContainmentError(error);
			// Spawn failure has no exit event. Other errors (e.g. a failed
			// signal) do not establish that the guardian has exited.
			if (process.platform === "win32" ? !proc.pid && containment.confirmed() : proc.pid === undefined) finish(null);
		});
		proc.on("exit", (helperCode) => {
			if (this.proc !== proc || exit) return;
			exit = { helperCode };
			this.processExited = true;
			this.beginProcessDrain(containment);
			// A grandchild may keep the pipes open. Give buffered replies a
			// brief drain window, then close using the same writer result.
			drainTimer = setTimeout(() => finish(helperCode), 250);
			drainTimer.unref?.();
		});
		proc.on("close", code => {
			if (process.platform === "win32" && !this.writerReleased && !exit && !containment.confirmed()) return;
			finish(code);
		});
	}

	private writerExitCode(containment: ChristinaProcessContainment, helperCode: number | null): number | null {
		try {
			// A null result from an authenticating supervisor means unknown,
			// not permission to fall back to the helper's own (possibly zero) code.
			return containment.writerExitCode ? containment.writerExitCode(helperCode) : helperCode;
		} catch (error) {
			this.recordContainmentError(error);
			return null;
		}
	}

	private syncStdoutRef(): void {
		const stdout = this.proc?.stdout as { ref?: () => void; unref?: () => void } | null | undefined;
		if (!stdout) return;
		if (this.pending.size > 0) stdout.ref?.();
		else stdout.unref?.();
	}

	private disposePipes(proc: ChildProcess | null): void {
		if (!proc) return;
		this.buffer = "";
		for (const stream of [proc.stdout, proc.stderr]) {
			if (!stream) continue;
			try {
				stream.removeAllListeners("data");
				stream.destroy();
			} catch {
				// Best effort stream cleanup.
			}
		}
	}

	private handleClose(code: number | null): void {
		const exited = this.hasExited();
		if (exited && this.isProcessConfirmedDead()) this.remoteCommands.clear();
		if (!this.alive) return;
		this.alive = false;
		this.reports?.invalidate();
		this.buffer = "";
		this.uiRequestHandler = undefined;
		this.seenUIRequests.clear();
		const detail = exited ? `Worker RPC process exited (code ${code}).` : "Worker RPC disconnected.";
		const error = new RpcDeliveryUnknownError(`${detail} ${this.stderrText()}`.trim());
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
		this.syncStdoutRef();
		const listeners = [...this.exitListeners];
		this.exitListeners.clear();
		for (const listener of listeners) {
			try { listener(code); }
			catch { /* A listener must not block the other observers or drain cleanup. */ }
		}
	}

	private handleData(data: string): void {
		for (let start = 0; this.alive && start < data.length;) {
			const newline = data.indexOf("\n", start);
			// Replies may contain entire conversations and tool outputs. The newline,
			// not a size limit, marks the end of an ordinary RPC frame.
			this.buffer += newline < 0 ? data.slice(start) : data.slice(start, newline);
			if (newline < 0) return;
			const line = this.buffer.trim();
			this.buffer = "";
			start = newline + 1;
			if (line) this.handleLine(line);
		}
	}

	private handleLine(line: string): void {
		if (!this.alive) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const message = parsed as Record<string, unknown>;

		if (message.type === "response") {
			if (this.reports && message.command === "get_state" && typeof message.id === "string" && message.id.startsWith(REPORT_NOTICE)) {
				const [request, proof, extra] = message.id.slice(REPORT_NOTICE.length).split(":");
				if (extra !== undefined || this.remoteCommands.get(request)?.command !== "get_state") return;
				this.reports.prove(request, proof);
				message.id = request;
			}
			if (typeof message.id !== "string" || typeof message.success !== "boolean") return;
			const id = message.id;
			const entry = this.pending.get(id);
			const remote = this.remoteCommands.get(id);
			const command = remote?.command;
			if (!command || message.command !== command) return;
			// Even a rejected command is terminal. Notify detached prompt owners only
			// after clearing the remote fence, and never replay the original command.
			this.remoteCommands.delete(id);
			if (message.success) {
				entry?.resolve(message.data);
				if (command === "prompt") {
					if ((message.data as { disposition?: unknown })?.disposition === "started") this.reports?.started(id);
					try {
						// A multi-part operation can commit synchronously at the
						// wire ACK, before a later cancellation or process close.
						if (entry) remote.onPromptAcknowledged?.(message.data);
						else remote.onLatePromptSuccess?.(message.data);
					} catch { /* A callback must not interrupt parsing subsequent RPC messages. */ }
				}
			} else {
				const error = new Error(typeof message.error === "string" ? message.error : "RPC command failed");
				if (entry) entry.reject(error);
				else if (command === "prompt") {
					try { remote.onLatePromptRejection?.(error); }
					catch { /* A callback must not interrupt parsing subsequent RPC messages. */ }
				}
			}
			return;
		}

		if (message.type === "extension_ui_request" && typeof message.id === "string") {
			if (message.method === "notify" && typeof message.message === "string") {
				if (message.message.startsWith(REPORT_NOTICE)) {
					this.reports?.receive(message.message.slice(REPORT_NOTICE.length));
					return;
				}
				if (this.radius?.receive(message.message, this.guardChannel?.ready ? this.onRadiusPayg : undefined)) return;
				if (message.message.startsWith(GUARD_NOTICE)) {
					this.guardChannel?.receive(message.message);
					if (!this.guardChannel?.ready) this.reports?.invalidate();
					return;
				}
				// An existing session_start witness also invalidates outstanding
				// parent replies, even if the archive ID stayed the same.
				const previous = this.abortQueue.binding;
				if (this.abortQueue.receive(message.message)) {
					if (previous !== this.abortQueue.binding) this.onWorkerRebind?.();
					return;
				}
				if (message.message.startsWith(TREE_CHANNEL_PREFIX)) {
					// The local channel capability is private and never forwarded as worker activity.
					this.receiveTreeChannel(message.message);
					return;
				}
				if (message.message.startsWith("MPEP_CHRISTINA_TREE_PROOF:")) return; // Private legacy receipts.
			}
			if (this.seenUIRequests.has(message.id)) return;
			this.seenUIRequests.add(message.id);
			if (this.seenUIRequests.size > 500) {
				const oldest = this.seenUIRequests.values().next().value;
				if (oldest !== undefined) this.seenUIRequests.delete(oldest);
			}
			const proc = this.proc;
			let answered = false;
			const respond: RpcUIResponder = async (response) => {
				const stdin = proc?.stdin;
				if (answered || !this.alive || this.hasExited() || this.proc !== proc || !stdin?.writable) return false;
				answered = true;
				const line = `${JSON.stringify({ type: "extension_ui_response", id: message.id, ...response })}\n`;
				return await new Promise<boolean>((resolve, reject) => {
					const timer = setTimeout(() => {
						reject(new RpcDeliveryUnknownError("Timed out waiting for the local UI response write."));
					}, UI_WRITE_TIMEOUT_MS);
					try {
						stdin.write(line, (error) => {
							clearTimeout(timer);
							if (error) reject(new RpcDeliveryUnknownError("The local UI response write failed.", error));
							else resolve(true);
						});
					} catch (error) {
						clearTimeout(timer);
						reject(new RpcDeliveryUnknownError("The local UI response write failed.", error));
					}
				});
			};
			try {
				// Consume the private RPC dialog before any Ask or approval handler.
				if (message.method === "select" && typeof message.title === "string" && message.title.startsWith(SUPPLEMENT_PREFIX)) {
					const frame = this.guardChannel?.readSupplement(message.title);
					if (frame && this.onWorkerSupplement?.(frame.sessionId, frame.message)) {
						void respond({ value: SUPPLEMENT_ACCEPTED }).catch(() => undefined);
						return;
					}
				} else if (this.uiRequestHandler?.(message, respond)) return;
			} catch {
				// Never leave an unclaimed dialog hanging.
			}
			if (message.method === "select" || message.method === "confirm" || message.method === "input" || message.method === "editor") {
				void respond({ cancelled: true }).catch(() => undefined);
			}
			return;
		}

		if (typeof message.type === "string") {
			const event = message as unknown as RpcEvent;
			for (const listener of this.listeners) listener(event);
		}
	}

	private isProcessRunning(proc: ChildProcess | null): proc is ChildProcess {
		return Boolean(
			proc &&
			!this.processExited &&
			proc.exitCode === null &&
			proc.signalCode === null &&
			!proc.killed,
		);
	}

	private remoteWriterDrained(): boolean {
		return this.hasExited() && this.isProcessConfirmedDead();
	}

	/** Local cancellation is not a remote terminal event and does not release this fence. */
	hasOutstandingRemoteCommands(): boolean {
		if (this.remoteCommands.size === 0 || this.remoteWriterDrained()) return false;
		for (const { command } of this.remoteCommands.values()) {
			if (!READ_ONLY_COMMANDS.has(command)) return true;
		}
		return false;
	}

	/** Remains true after the foreground prompt waiter times out or is cancelled. */
	hasUnconfirmedPrompt(scope: "any" | "instruction" = "any"): boolean {
		if (this.remoteCommands.size === 0 || this.remoteWriterDrained()) return false;
		for (const { command, instruction } of this.remoteCommands.values()) {
			if (command === "prompt" && (scope === "any" || instruction)) return true;
		}
		return false;
	}

	/** Guarded idle release waits for every earlier RPC handler, including reads. */
	hasOutstandingRemoteRequests(): boolean {
		return this.remoteCommands.size > 0 && !this.remoteWriterDrained();
	}

	/** Opt-in only. The fleet must supply a live, lease-backed original owner.
	 * Losing any proof after this point must never select the legacy writer. */
	async negotiateReports(
		owner: ReportDispatchOwner,
		signal?: AbortSignal,
		allowHandoff?: (taking: boolean) => boolean,
	): Promise<boolean> {
		const { proc, guardChannel: guard, treeChannel: tree } = this;
		const binding = this.abortQueue.binding;
		if (this.reports) throw new Error("Worker report negotiation already attempted.");
		// Unadvertised residents keep their original path. An explicit managed
		// offer, however, may not silently downgrade on a missing proof.
		if (owner.archive && !guard?.offersReports) return false;
		if (!tree?.pages || !guard || !binding) {
			if (owner.archive) throw new Error("Incomplete managed report binding.");
			return false;
		}
		const admission = guard.admission;
		const { instanceId } = tree.pages;
		const current = () => this.alive && !this.hasExited() && this.proc === proc && tree.proc === proc &&
			this.treeChannel === tree && this.guardChannel === guard && guard.ready && guard.admission === admission &&
			(admission === "registered" || (admission === "disabled" && !this.approvalRequired)) &&
			this.abortQueue.binding === binding && binding.sessionId === owner.sessionId &&
			tree.pages?.sessionId === owner.sessionId && tree.pages.instanceId === instanceId;
		if (!current() || this.hasOutstandingRemoteCommands()) throw new Error("Worker report binding is not ready.");
		const launch = reportLaunchKey(guard.token);
		const input = proc?.stdin;
		const writable = () => !!input?.writable && proc?.stdin === input && current() && !signal?.aborted;
		const dispatch = this.reports = new ReportDispatch(owner, instanceId, launch, current, allowHandoff && {
			ready: taking => writable() && !this.hasOutstandingRemoteCommands() && allowHandoff(taking),
			write: line => {
				if (!input || !writable()) return "unwritten";
				// Not an RPC command: never reserve an ordinary prompt waiter.
				// Backpressure, callback errors and even a synchronous throw may
				// follow a partial write. Only a protected peer receipt can advance it.
				try { input.write(line, () => {}); }
				catch { /* The issued registration stays fenced. */ }
				return "attempted";
			},
		});
		const supported = await dispatch.negotiate(launch, command => this.sendWithTimeout({ ...command }, 5_000, signal));
		if (!supported && owner.archive) {
			dispatch.invalidate();
			throw new Error("Missing managed report handshake.");
		}
		if (!supported && this.reports === dispatch) this.reports = undefined;
		return supported;
	}

	/** Capture at Ask registration. Null means a protected binding has no
	 * witnessed task; only undefined denotes an ordinary legacy client. */
	get reportTask(): string | null | undefined {
		return this.reports || this.guardChannel?.offersReports ? this.reports?.task ?? null : undefined;
	}

	parkedAsk(reportId: string): void {
		if (!this.hasUnconfirmedPrompt("instruction")) this.reports?.parkedAsk(reportId);
	}

	excludeParkedAsk(): void {
		this.reports?.excludeParkedAsk();
	}

	collectReport(cursor: "settled" | "previous", delivery?: DeliveryCheck) {
		return this.reports?.collect(cursor, delivery && !this.hasOutstandingRemoteCommands() ? delivery : undefined);
	}

	send(
		command: Record<string, unknown>,
		timeoutMs?: number,
		signal?: AbortSignal,
		onLatePromptRejection?: LatePromptRejection,
		onLatePromptSuccess?: LatePromptSuccess,
		onPromptAcknowledged?: (data: unknown) => void,
		resumeReport?: ReportAnswer,
	): Promise<unknown> {
		const stdin = this.proc?.stdin;
		if (!stdin?.writable || !this.alive || this.hasExited()) return Promise.reject(new Error("Worker RPC process is not running"));
		if (signal?.aborted) return Promise.reject(new Error("Operation aborted."));
		if (this.guardChannel && !this.guardChannel.ready && command.type !== "get_state" && command.type !== "abort" && command.type !== "abort_bash") {
			return Promise.reject(new Error("Worker deletion approval chain is not ready."));
		}
		if (this.remoteCommands.size >= 4096) {
			return Promise.reject(new Error("Worker has too many unacknowledged requests; inspect or restart it."));
		}
		const id = `req-${++this.nextId}`;
		const type = typeof command.type === "string" && command.type ? command.type : "unknown";
		if (type === HANDOFF_COMMAND) return Promise.reject(new Error("Reserved worker report control."));
		return new Promise((resolve, reject) => {
			const instruction = command.streamingBehavior === "steer" || command.streamingBehavior === "followUp";
			if (this.guardChannel?.offersReports && !this.reports &&
				((type === "prompt" && instruction) || type === "steer" || type === "follow_up" || type === REPORT_PROMPT)) {
				throw new Error("Managed worker report negotiation is incomplete.");
			}
			if ((type === "steer" || type === "follow_up" || type === REPORT_PROMPT) && this.reports) {
				throw new Error("Use the authorized worker prompt route.");
			}
			if (resumeReport !== undefined && (!this.reports || type !== "prompt" || !instruction)) {
				throw new Error("The original report binding is unavailable.");
			}
			const dispatch = type === "prompt" && instruction ? this.reports?.prepare(id, command, resumeReport) : undefined;
			const line = dispatch?.line ?? `${JSON.stringify({ ...command, id })}\n`;
			if (signal?.aborted) {
				dispatch?.cancel();
				reject(new Error("Operation aborted."));
				return;
			}
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				finish(() => reject(new RpcDeliveryUnknownError("Operation aborted while waiting for an RPC response.")));
			};
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(id);
				this.syncStdoutRef();
				fn();
			};
			if (signal) {
				signal.addEventListener("abort", onAbort, { once: true });
			}
			if (timeoutMs && timeoutMs > 0) {
				timer = setTimeout(() => {
					finish(() => reject(new RpcDeliveryUnknownError(`RPC command "${type}" timed out after ${timeoutMs}ms`)));
				}, timeoutMs);
			}
			this.pending.set(id, {
				resolve: (data) => finish(() => resolve(data)),
				reject: (err) => finish(() => reject(err)),
			});
			this.remoteCommands.set(id, {
				command: type,
				instruction,
				onLatePromptRejection, onLatePromptSuccess, onPromptAcknowledged,
			});
			this.syncStdoutRef();
			try {
				stdin.write(line, (error) => {
					if (error) {
						// An async write failure does not prove the worker read no bytes.
						finish(() => reject(new RpcDeliveryUnknownError("The RPC command write failed.", error)));
					}
				});
			} catch (error) {
				// Once we entered a protected writer even a synchronous throw
				// may follow a partial write. Retain the original remote fence.
				if (dispatch) return finish(() => reject(new RpcDeliveryUnknownError("The report prompt write failed.")));
				this.remoteCommands.delete(id);
				finish(() => reject(error instanceof Error ? error : new Error(String(error))));
			}
		});
	}

	sendWithTimeout(command: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<unknown> {
		return this.send(command, ms, signal);
	}

	prompt(
		message: string,
		streamingBehavior?: "steer" | "followUp",
		signal?: AbortSignal,
		timeoutMs?: number,
		onLateRejection?: LatePromptRejection,
		onLateSuccess?: LatePromptSuccess,
		onAcknowledged?: (data: unknown) => void,
		resumeReport?: ReportAnswer,
	): Promise<unknown> {
		const cmd: Record<string, unknown> = { type: "prompt", message };
		if (streamingBehavior) cmd.streamingBehavior = streamingBehavior;
		return this.send(cmd, timeoutMs, signal, onLateRejection, onLateSuccess, onAcknowledged, resumeReport);
	}

	steer(message: string, signal?: AbortSignal): Promise<unknown> {
		return this.send({ type: "steer", message }, undefined, signal);
	}

	followUp(message: string, signal?: AbortSignal): Promise<unknown> {
		return this.send({ type: "follow_up", message }, undefined, signal);
	}

	abort(): Promise<unknown> {
		return this.send({ type: "abort" }, 5_000);
	}

	abortRetry(): Promise<unknown> {
		return this.send({ type: "abort_retry" }, 5_000);
	}

	getState(): Promise<Record<string, unknown>> {
		return this.sendWithTimeout({ type: "get_state" }, 5_000) as Promise<Record<string, unknown>>;
	}

	private receiveTreeChannel(message: string): void {
		// Invalidate in-flight reads immediately. Once a process announces
		// pages, an unpaired v1 notice cannot downgrade that same process.
		this.treeChannel = undefined;
		const proc = this.proc;
		const capability = parseTreeChannel(message);
		if (!capability) {
			this.treeOffer = { proc, pending: message.startsWith(PAGE_OFFER) && message.length <= 8192 ? message : undefined };
			return;
		}
		if (this.treeOffer?.proc !== proc) {
			this.treeOffer = undefined;
			this.treeChannel = { capability, proc };
			return;
		}
		const pending = this.treeOffer.pending;
		this.treeOffer.pending = undefined;
		const pages = pending && verifyOffer(capability, pending);
		if (pages) this.treeChannel = { capability, proc, pages };
	}

	getVerifiedTree(signal?: AbortSignal): Promise<VerifiedTree> {
		return this.readInspection(async ({ capability, pages }) => {
			const tree = await readTreeChannel(capability, signal);
			if (pages && (tree.sessionId !== pages.sessionId || tree.instanceId !== pages.instanceId)) {
				throw new TreeInspectionError("Worker tree identity changed during inspection.");
			}
			return tree;
		}, signal);
	}

	async getInspectionPage(query: InspectionQuery, signal?: AbortSignal): Promise<InspectionResult> {
		checkInspectionQuery(query);
		return this.readInspection(async ({ capability, pages }) => {
			// Choose exactly once, never retry a failed page against another binding.
			if (!pages) return inspectSnapshot(query, await readTreeChannel(capability, signal));
			const page = await requestPage(capability, query, signal);
			return reviewInspection(query, pages, page);
		}, signal);
	}

	private async readInspection<T>(read: (channel: BoundTreeChannel) => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (signal?.aborted) throw new Error("Worker tree inspection was cancelled.");
		const proc = this.proc;
		if (this.alive && this.isProcessRunning(proc) && this.treeChannel?.proc !== proc && this.treeOffer?.proc !== proc) {
			// The startup notice arrives before the first native reply. This probe
			// only waits for startup, never supplies the tree's session identity.
			try { await this.sendWithTimeout({ type: "get_state" }, 5_000, signal); }
			catch { /* The capability check below is authoritative. */ }
		}
		if (signal?.aborted) throw new Error("Worker tree inspection was cancelled.");
		const channel = this.treeChannel;
		if (!this.alive || !channel || proc !== this.proc || channel.proc !== proc || (proc && !this.isProcessRunning(proc))) {
			throw new Error("Worker read-only tree channel is unavailable. Reload or restart the worker before reading its tree.");
		}
		try {
			const tree = await read(channel);
			if (signal?.aborted) throw new TreeInspectionError("Worker tree inspection was cancelled.");
			if (!this.alive || proc !== this.proc || channel !== this.treeChannel || (proc && !this.isProcessRunning(proc))) {
				throw new TreeInspectionError("Worker tree channel changed during inspection. Read the current tree again.");
			}
			return tree;
		} catch (error) {
			if (signal?.aborted) throw new TreeInspectionError("Worker tree inspection was cancelled.");
			if (error instanceof TreeInspectionError || error instanceof ChristinaToolError) throw error;
			throw new Error("Worker read-only tree channel is unavailable or was interrupted. Read the current tree again or restart the worker.");
		}
	}

	getTree(signal?: AbortSignal): Promise<{ tree: unknown[]; leafId: string | null }> {
		return this.sendWithTimeout({ type: "get_tree" }, 10_000, signal) as Promise<{ tree: unknown[]; leafId: string | null }>;
	}

	getEntries(since?: string): Promise<{ entries: unknown[]; leafId: string | null }> {
		return this.sendWithTimeout(
			since ? { type: "get_entries", since } : { type: "get_entries" },
			10_000,
		) as Promise<{ entries: unknown[]; leafId: string | null }>;
	}

	getMessages(): Promise<{ messages: unknown[] }> {
		return this.sendWithTimeout({ type: "get_messages" }, 10_000) as Promise<{ messages: unknown[] }>;
	}

	getSessionStats(): Promise<Record<string, unknown>> {
		return this.sendWithTimeout({ type: "get_session_stats" }, 10_000) as Promise<Record<string, unknown>>;
	}

	getCommands(signal?: AbortSignal): Promise<{ commands?: Array<{ name?: unknown; source?: unknown; description?: unknown }> }> {
		return this.sendWithTimeout({ type: "get_commands" }, 5_000, signal) as Promise<{
			commands?: Array<{ name?: unknown; source?: unknown; description?: unknown }>;
		}>;
	}

	/**
	 * Ask Pi's RPC server to flush and exit cleanly by closing stdin.
	 * Shares one single stop promise/deadline per process lifecycle. Measures RPC
	 * event-loop responsiveness via `get_state` (not `abort`, which can legitimately
	 * take >1s to unwind a tool) so responsive workers always get `responsiveTimeoutMs`
	 * (default 15s) to finish pending credential/MCP writes.
	 */
	gracefulStop(responsiveTimeoutMs = 15_000, unresponsiveTimeoutMs = 2_000): Promise<void> {
		this.preparing?.abort();
		if (this.stopPromise) return this.stopPromise;
		const promise = this.performGracefulStop(responsiveTimeoutMs, unresponsiveTimeoutMs).finally(() => {
			// Cache only while in-flight so a retry can re-attempt stop if the child
			// timed out without actually exiting.
			if (this.stopPromise === promise) {
				this.stopPromise = undefined;
			}
		});
		this.stopPromise = promise;
		return promise;
	}

	private async performGracefulStop(responsiveTimeoutMs: number, unresponsiveTimeoutMs: number): Promise<void> {
		const proc = this.proc;
		const containment = this.containment;
		const stopManaged = async () => {
			try {
				await containment?.stop();
			} catch (error) {
				if (this.proc === proc) this.recordContainmentError(error);
				throw error;
			}
		};
		this.exitListeners.clear();
		if (!this.writerReleased || !this.isProcessRunning(proc)) {
			if (this.proc === proc) this.handleClose(null);
			await stopManaged();
			return;
		}

		let responsive = false;
		if (this.alive) {
			responsive = await this.send({ type: "get_state" }, 1_000).then(
				() => true,
				() => false,
			);
		}
		const totalBudgetMs = responsive ? responsiveTimeoutMs : unresponsiveTimeoutMs;
		const deadline = Date.now() + totalBudgetMs;

		// Pi 1.11 handles EOF by awaiting runtime disposal, including session abort,
		// shutdown hooks, and pending credential writes. First request abort while
		// the RPC channel is open, using the same stop deadline even if the probe failed.
		if (this.alive) {
			const abortBudgetMs = Math.max(500, deadline - Date.now());
			await this.send({ type: "abort" }, abortBudgetMs).catch(() => undefined);
		}

		if (this.proc !== proc) return;
		this.handleClose(null);
		if (!this.isProcessRunning(proc)) {
			await stopManaged();
			return;
		}
		const remainingWaitMs = Math.max(250, deadline - Date.now());
		await new Promise<void>((resolve) => {
			let finished = false;
			const done = () => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				proc.removeListener("close", done);
				proc.removeListener("exit", done);
				resolve();
			};
			const timer = setTimeout(done, remainingWaitMs);
			proc.once("close", done);
			proc.once("exit", done);
			try {
				proc.stdin?.end();
			} catch {
				done();
			}
		});
		await stopManaged();
	}

	kill(): void {
		this.preparing?.abort();
		if (this.writerReleased && this.isProcessRunning(this.proc)) {
			void this.send({ type: "abort" }, 1_000).catch(() => undefined);
		}
		void this.containment?.stop().catch((error: unknown) => this.recordContainmentError(error));
		this.handleClose(null);
	}

	private recordContainmentError(error: unknown): void {
		this.recordDiagnostic(error instanceof Error ? error.message : String(error));
	}

	private recordDiagnostic(text: string): void {
		if (!text) return;
		this.stderrTail.push(text.slice(-MAX_STDERR_CHUNK_CHARS));
		if (this.stderrTail.length > 20) this.stderrTail.shift();
	}

	killSync(): void {
		this.preparing?.abort();
		try {
			this.containment?.force();
		} catch (error) {
			// Keep an unproven drain distinct from a confirmed stop.
			this.recordContainmentError(error);
		}
		this.handleClose(null);
	}
}
