/**
 * Minimal JSONL-RPC client for a resident `pi --mode rpc` subprocess.
 *
 * Modeled on pi-coding-agent's own RpcClient, but spawns through the same
 * pi-invocation detection as the CLI (handles node script / bun / compiled
 * binary installs) and supports killing the whole process tree, which matters
 * on Windows where the RPC child is itself a `node` wrapper.
 *
 * Protocol (newline-delimited JSON on stdio):
 *   request:  { id, type: "<command>", ... }
 *   response: { id, type: "response", command, success, data | error }
 *   event:    raw event objects ({ type: "agent_end", ... }) — NOT wrapped.
 *
 * Hardening notes (from review):
 *   - stdout is decoded with a persistent StringDecoder so multibyte UTF-8
 *     characters split across chunks are not corrupted;
 *   - stdin carries an error listener: a child closing stdin mid-write would
 *     otherwise raise an asynchronous EPIPE that crashes the parent;
 *   - extension UI requests default to cancellation; a scoped handler may
 *     retain deletion-approval selects until the supervising agent decides;
 *   - transport closure and OS process reaping are separate: closed pipes
 *     do not prove that all the child processes have stopped.
 */

import { getAgentDir, type RpcResponse, type RpcSessionState } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { RadiusReceiver } from "../radius.ts";
import { THINKING_LEVELS } from "../agents/catalog.ts";
import { getPiInvocation } from "../startup/pi-invocation.ts";
import { ASK_SUPERVISOR } from "./ask-submission.ts";
import { COMMAND_WORK_EVENT, framePrompt, framePromptSeal, frameTaskSteer, readCommandWork } from "./command-work.ts";
import { readReport, REPORT_EVENT, REPORT_NOTICE } from "./report.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isPluginEnabled } from "../../manager/preferences.ts";
import { askChildEnv, askReplyPrompt, readAskChannel, requireAskReceipt, type AskCard, type AskReceipt } from "../../shared/ask.ts";
import { DELETE_GUARD_CHILD_ENV } from "../../shared/delete-approval.ts";
import { CHILD_CAPABILITY_ENV, CHILD_CAPABILITY_NOTICE, type ChildCapabilities } from "../extension-guard.ts";
import { PosixProcessSupervisor, type PosixProcessTree } from "../process/posix-supervisor.ts";
import { getSelfStartId, OwnedProcessReaper } from "../process/reaper.ts";
import { WindowsProcessJob, type WindowsProcessTree } from "../process/windows-job.ts";

export { getPiInvocation };

/** Bound a single incomplete JSONL stdout line to prevent OOM from malformed child output. */
const MAX_RPC_LINE_CHARS = 64 * 1024 * 1024;
/** Cap seen extension UI request IDs on long-lived resident children. */
const MAX_SEEN_UI_REQUESTS = 2048;
const PROMPT_FIRST_PROBE_MS = 30_000;
const PROMPT_PROBE_INTERVAL_MS = 5_000;
const PROMPT_IDLE_TIMEOUT_MS = 120_000;
const STATE_TIMEOUT_MS = 5_000;
const WINDOWS_JOB_READY = "windows-job-ready";
const MAX_PROMPT_PROBE_FAILURES = 3;
const PROMPT_FORWARD_EVENTS = new Set([
	"agent_start", "agent_end", "agent_settled", "turn_start", "turn_end",
	"message_start", "message_update", "message_end",
	"tool_execution_start", "tool_execution_update", "tool_execution_end",
	"auto_retry_start", "auto_retry_end", "compaction_start", "compaction_end",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start", "summarization_retry_finished",
]);

/** A negative response from Pi, not a broken connection. */
export class RpcCommandError extends Error {
	readonly command: string;

	constructor(command: string, message: string) {
		super(message);
		this.name = "RpcCommandError";
		this.command = command;
	}
}

/** Responsive, but no reply or run start established that the prompt was accepted. */
export class RpcPromptUnconfirmedError extends Error {}

export interface RpcExpectedSession {
	id: string;
	/** Absolute path passed to --session, when reopening already selected history. */
	file?: string;
}

/** A different session is not a startup delay or a retryable state-probe failure. */
export class RpcSessionMismatchError extends Error {
	constructor(field: "sessionId" | "sessionFile" | "sessionInstance", expected: string, received: unknown) {
		const actual = typeof received === "string" ? JSON.stringify(received) : "<missing or invalid>";
		super(`pi RPC ${field} mismatch: expected ${JSON.stringify(expected)}, received ${actual}`);
		this.name = "RpcSessionMismatchError";
	}
}

function assertSession(state: unknown, expected: RpcExpectedSession): void {
	const { sessionId, sessionFile } = (state ?? {}) as RpcState;
	if (sessionId !== expected.id) throw new RpcSessionMismatchError("sessionId", expected.id, sessionId);
	if (expected.file !== undefined && (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) ||
		path.normalize(sessionFile) !== path.normalize(expected.file))) {
		// Match the selected path, not an alias or a different same-ID history file.
		throw new RpcSessionMismatchError("sessionFile", expected.file, sessionFile);
	}
}

/** The request could not be sent, or the transport stopped answering. */
export class RpcTransportError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RpcTransportError";
	}
}

class RpcProtocolError extends RpcTransportError {}

/** Locally generated diagnostic only. Never include the frame or child stderr. */
export class RpcFrameTooLargeError extends RpcProtocolError {
	constructor() {
		super(`Subagent interrupted: an incomplete RPC stdout frame exceeded the ${MAX_RPC_LINE_CHARS}-character limit.`);
	}
}

/** Lost contact alone cannot invalidate a previously authenticated answer. */
export function lostRpcContact(error: unknown): boolean {
	return error instanceof RpcTransportError && !(error instanceof RpcProtocolError);
}

/** Loosely typed on purpose: we only read a handful of event fields. */
export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

interface PromptDispatchObserver {
	promptId?: string;
	onSent(): void;
	onPreflightRejected(): void;
	/** The warning lasts only until the preflight watchdog hands off or retires.
	 * A run start disarms it but does not stand in for the RPC receipt. */
	onStartUnconfirmed?(until: AbortSignal): void;
}

/** One passive receipt slot per actual Ask write. No payload, promise or timer
 * survives the caller's deadline here; only the exact RPC ID can decide it. */
export interface AskReplyState {
	outcome?: AskReceipt | "rejected";
}

interface PendingRequest {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	observer?: PromptDispatchObserver;
	seal?: boolean;
}

type RpcState = Pick<RpcSessionState, "sessionId" | "sessionFile" | "isStreaming" | "isCompacting" | "pendingMessageCount">;
type PromptReceipt = Extract<RpcResponse, { command: "prompt"; success: true }>["data"];

function requireRunState(state: unknown): RpcState {
	if (!state || typeof state !== "object") throw new RpcProtocolError("Invalid RPC state response");
	const { isStreaming, isCompacting, pendingMessageCount } = state as RpcState;
	if (typeof isStreaming !== "boolean" || typeof isCompacting !== "boolean" ||
		!Number.isSafeInteger(pendingMessageCount) || pendingMessageCount < 0) {
		throw new RpcProtocolError("Invalid RPC state response");
	}
	return state as RpcState;
}

interface SessionDisplay {
	model?: string;
	thinking?: string;
}

function isModelPart(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

/** Update only the staged display fields, never retain Pi's model object (it may include headers).
 * Missing or malformed fields independently keep the launch plan or the last committed values. */
function applyVerifiedDisplay(display: SessionDisplay, { model, thinkingLevel }: Partial<RpcSessionState>): void {
	if (isModelPart(model?.provider) && isModelPart(model?.id)) {
		display.model = `${model.provider}/${model.id}`;
	}
	if (typeof thinkingLevel === "string" && THINKING_LEVELS.has(thinkingLevel)) {
		display.thinking = thinkingLevel;
	}
}

function requirePromptReceipt(data: unknown): PromptReceipt {
	const disposition = (data as Partial<PromptReceipt> | null | undefined)?.disposition;
	if (disposition !== "started" && disposition !== "queued" && disposition !== "handled") {
		throw new RpcProtocolError("Invalid RPC prompt response: expected a prompt disposition");
	}
	return { disposition };
}

export type RpcUIResponse = { value: string } | { cancelled: true };
export type RpcUIResponder = (response: RpcUIResponse) => boolean;
/** Return true only when the request has been handled or deliberately retained. */
export type RpcUIRequestHandler = (request: Record<string, unknown>, respond: RpcUIResponder) => boolean;

function resolveChildAgentDir(override: string | undefined): string {
	if (override === undefined) return path.resolve(getAgentDir());
	// Pi interprets tilde and file URLs before path.resolve. Scope an explicit
	// child override to this synchronous call; never leave it in the parent env.
	const key = "PI_CODING_AGENT_DIR";
	const previous = process.env[key];
	process.env[key] = override;
	try {
		return path.resolve(getAgentDir());
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
}

interface SpawnObserver {
	/** Persist the containment token before launch; return its lease-owned receipt path. */
	beforeSpawn(tree?: WindowsProcessTree | PosixProcessTree): string | void;
	afterSpawn(pid: number): void;
	/** No OS child was created, unlike a spawned process whose status is unknown. */
	spawnFailed(): void;
}

/** Only decoded text already scanned without finding LF belongs here. */
class RpcLineBuffer {
	private readonly blocks: string[] = [];
	private readonly fragments: string[] = [];
	private fragmentChars = 0;
	length = 0;

	append(text: string): void {
		this.length += text.length;
		this.fragments.push(text);
		this.fragmentChars += text.length;

		// Nonempty reads, even one character at a time, retain at most 8192
		// blocks and fewer than 8192 loose fragments at the incomplete-line limit.
		if (this.fragmentChars >= 8192) {
			this.blocks.push(this.fragments.join(""));
			this.fragments.length = 0;
			this.fragmentChars = 0;
		}
	}

	finish(last: string): string {
		if (!this.length) return last;
		this.fragments.push(last);
		const line = this.blocks.concat(this.fragments).join("");
		this.clear();
		return line;
	}

	clear(): void {
		this.blocks.length = 0;
		this.fragments.length = 0;
		this.fragmentChars = 0;
		this.length = 0;
	}
}

export class RpcSubprocess {
	private proc: ChildProcess | null = null;
	private spawnObserver: SpawnObserver | undefined;
	private startup: AbortController | undefined;
	private startupRevoked = false;
	private rpcInputReleased = false;
	private assertInitialPrompt?: () => void;
	private posixSupervisor: PosixProcessSupervisor | undefined;
	private windowsJob: WindowsProcessJob | undefined;
	private readonly stdoutLine = new RpcLineBuffer();
	private readonly stdoutReads: string[] = [];
	private stdoutOffset = 0;
	private stdoutDecoder = new StringDecoder("utf-8");
	private stderrDecoder = new StringDecoder("utf-8");
	private nextId = 0;
	private pending = new Map<string, PendingRequest>();
	private listeners = new Set<(event: RpcEvent) => void>();
	private exitListeners = new Set<(code: number | null, cause?: Error) => void>();
	private uiRequestHandler: RpcUIRequestHandler | undefined;
	private seenUIRequests = new Set<string>();
	private stderrTail: string[] = [];
	private reaper: OwnedProcessReaper | undefined;
	private stopping: Promise<void> | undefined;
	private stopFailure: Error | undefined;
	private forwardEventVersion = 0;
	private lastForwardEventAt = 0;
	private runStartVersion = 0;
	private activePromptId: string | undefined;
	private inputRevoked = false;
	private pendingSteerId: string | undefined;
	readonly askChannel: string | undefined;
	private readonly askReplies = new Map<string, AskReplyState>();
	onRadiusPayg?: () => void;
	private radius?: RadiusReceiver;
	private capabilityToken: string | undefined;
	private capabilityGeneration = 0;
	// Unconfirmed preferences must never be interpreted as an opt-out.
	private guardRequired: (generation: number) => boolean = () => true;
	private childCapabilities: ChildCapabilities | undefined;
	private readonly cwd: string;
	private readonly args: string[];
	private readonly env: Record<string, string> | undefined;
	private assertSpawnInputs?: () => void;
	private readonly expectedSession?: RpcExpectedSession;

	/** True while RPC is usable; use hasConfirmedExit() for OS process state. */
	alive = false;

	constructor(cwd: string, args: string[], env?: Record<string, string>, assertSpawnInputs?: () => void, expectedSession?: RpcExpectedSession) {
		this.cwd = cwd;
		this.args = args;
		this.env = env;
		this.askChannel = env && readAskChannel(env);
		this.assertSpawnInputs = assertSpawnInputs;
		this.assertInitialPrompt = expectedSession?.file ? assertSpawnInputs : undefined;
		this.expectedSession = expectedSession && { ...expectedSession };
	}

	onEvent(listener: (event: RpcEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Returns an unsubscribe function; completed runs must not accumulate. */
	onExit(listener: (code: number | null, cause?: Error) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	/** One run owns UI delegation at a time; all unclaimed dialogs still cancel. */
	onUIRequest(handler: RpcUIRequestHandler): () => void {
		this.uiRequestHandler = handler;
		return () => {
			if (this.uiRequestHandler === handler) this.uiRequestHandler = undefined;
		};
	}

	stderrText(): string {
		const lines = [...this.stderrTail];
		if (this.stopFailure) lines.push(this.stopFailure.message);
		return lines.join("\n");
	}

	/** Register the pool's synchronous writer journal before this client starts. */
	observeSpawn(observer: SpawnObserver): void {
		if (this.proc || this.stopping || this.spawnObserver) throw new Error("pi RPC spawn is already observed or has started");
		this.spawnObserver = observer;
	}

	/** Retirement revokes the launch gate now; process cleanup may start later. */
	revokeStartup(): void {
		this.startupRevoked = true;
		this.startup?.abort(new RpcTransportError("pi RPC startup was retired"));
	}

	async start(signal?: AbortSignal, display?: SessionDisplay): Promise<void> {
		if (this.startupRevoked) throw new RpcTransportError("pi RPC startup was retired");
		if (this.proc || this.startup || this.stopping) throw new Error("pi RPC client has already been started or is stopping");
		signal?.throwIfAborted();
		const startup = this.startup = new AbortController();
		const cancelled = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal;
		try {
			const proc = this.spawnProcess(cancelled);
			await this.handshake(proc, cancelled, display);
		} catch (error) {
			const failure = cancelled.aborted ? cancelled.reason : error;
			if (this.proc) {
				try {
					await this.stopAndConfirm();
				} catch (cleanupError) {
					throw new AggregateError([failure, cleanupError], `pi RPC startup and cleanup failed: ${String(cleanupError)}`);
				}
			}
			throw failure;
		} finally {
			this.startup = undefined;
		}
	}

	private spawnProcess(signal: AbortSignal): ChildProcess {
		// A managed writer must never silently downgrade to a raw RPC client
		// when a launch plan loses its final entry or its child marker.
		const guard = this.env?.[DELETE_GUARD_CHILD_ENV];
		const last = this.args.lastIndexOf("--extension");
		if (this.expectedSession && (!guard || !path.isAbsolute(guard) || last < 0 || this.args[last + 1] !== guard)) {
			throw new RpcProtocolError("Missing final managed delete-guard entry in subagent launch plan");
		}
		const invocation = getPiInvocation(this.args);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...this.env,
			// A parent can itself be a child. Never inherit its upward Ask channel.
			...askChildEnv(this.askChannel),
			PI_CODING_AGENT_DIR: resolveChildAgentDir(this.env?.PI_CODING_AGENT_DIR),
		};
		if (invocation.controlledBun) {
			// Keep runtime options under the same control as the explicitly supplied bunfig.
			for (const name of Object.keys(env)) {
				const key = name.toUpperCase();
				if (key === "BUN_OPTIONS" || key === "NODE_OPTIONS") delete env[name];
			}
		}
		// Private per-launch notices, never an ancestor's inherited protocol.
		delete env[CHILD_CAPABILITY_ENV];
		delete env.MPEP_SUBAGENT_MCP_SERVERS;
		delete env.MPEP_POSIX_BASH_ADAPTER_TOKEN;
		if (this.env?.[DELETE_GUARD_CHILD_ENV] || invocation.requiresBashAdapter) {
			const token = `${invocation.requiresBashAdapter ? "mac" : "guard"}:${randomUUID()}`;
			const initialGuard = isPluginEnabled("delete-guard");
			this.guardRequired = generation => generation === 1 ? initialGuard : isPluginEnabled("delete-guard");
			this.capabilityToken = env[CHILD_CAPABILITY_ENV] = token;
			this.radius = new RadiusReceiver(token);
			if (invocation.requiresBashAdapter) env.MPEP_POSIX_BASH_ADAPTER_TOKEN = token;
		}
		const windows = this.windowsJob = process.platform === "win32" ? new WindowsProcessJob() : undefined;
		const spec = windows ? windows.invocation(invocation.command, invocation.args, getSelfStartId() ?? "", env) : { ...invocation, env };
		const posix = this.posixSupervisor = PosixProcessSupervisor.create();
		const receipt = this.spawnObserver?.beforeSpawn(windows?.identity ?? posix?.identity);
		let proc: ChildProcess;
		try {
			windows?.setReceipt(receipt, spec.env);
			signal.throwIfAborted();
			this.assertSpawnInputs?.();
			signal.throwIfAborted();
			if (posix && this.spawnObserver && !receipt) throw new Error("Missing lease-owned POSIX supervisor receipt path");
			proc = posix ? posix.launch(invocation.command, invocation.args, this.cwd, env, receipt || undefined) : spawn(spec.command, spec.args, {
				cwd: this.cwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				env: spec.env,
				windowsHide: true,
				// Isolate the POSIX session so confirmed group members can be tracked.
				detached: process.platform !== "win32",
			});
		} catch (error) {
			// spawn() can throw synchronously (e.g. invalid cwd); clear the
			// starting writer journal before any caller can begin lease recovery.
			try {
				this.spawnObserver?.spawnFailed();
			} catch (journalError) {
				throw new AggregateError([error, journalError], "pi RPC spawn and writer journal update failed");
			}
			throw error;
		}
		this.proc = proc;
		this.reaper = new OwnedProcessReaper(proc, windows, posix);
		this.alive = true;

		proc.stdout?.on("data", (chunk: Buffer) => this.handleData(this.stdoutDecoder.write(chunk)));
		proc.stderr?.on("data", (chunk: Buffer) => {
			this.stderrTail.push(this.stderrDecoder.write(chunk));
			if (this.stderrTail.length > 10) this.stderrTail.shift();
		});
		// A child closing stdin mid-write raises EPIPE asynchronously; without a
		// listener this is an unhandled error that terminates the parent.
		proc.stdin?.on("error", (cause) => {
			this.handleClose(null, new RpcTransportError(`pi RPC stdin failed: ${cause.message}`, { cause }));
		});
		proc.on("error", (cause) => {
			this.handleClose(null, new RpcTransportError(`pi RPC process error: ${cause.message}`, { cause }));
		});
		proc.on("close", (code) => this.handleClose(windows ? windows.reportExitCode(code) : code));

		// Install the error listeners first: a failed spawn can report ENOENT on
		// the next tick even after returning a child with no PID.
		if (proc.pid === undefined) this.spawnObserver?.spawnFailed();
		else if (!windows && !posix) {
			this.rpcInputReleased = true;
			this.spawnObserver?.afterSpawn(proc.pid);
		}
		return proc;
	}

	private async handshake(proc: ChildProcess, signal: AbortSignal, display?: SessionDisplay): Promise<void> {
		const verifyRelease = () => {
			signal.throwIfAborted();
			if (!this.alive) throw new RpcTransportError("pi RPC supervisor closed during startup");
			this.assertSpawnInputs?.();
			signal.throwIfAborted();
		};
		if (this.windowsJob && proc.pid !== undefined) {
			const ready = new Promise((resolve, reject) => {
				this.pending.set(WINDOWS_JOB_READY, { command: WINDOWS_JOB_READY, resolve, reject });
			});
			const supervisorPid = await this.boundRequest(WINDOWS_JOB_READY, ready, 15_000, false, signal) as number;
			signal.throwIfAborted();
			if (!this.alive) throw new RpcTransportError("Windows RPC supervisor closed during startup");
			// The spawned PID is only the bootstrap wrapper. Journal the real
			// supervisor while it is still waiting for launch authorization.
			this.spawnObserver?.afterSpawn(supervisorPid);
			verifyRelease();
			this.windowsJob.authorize(proc);
			this.rpcInputReleased = true;
		}
		// Journal the registered supervisor while its native gate is still closed.
		if (this.posixSupervisor) {
			await this.posixSupervisor.authorize(signal, (pid) => this.spawnObserver?.afterSpawn(pid), verifyRelease);
			this.rpcInputReleased = true;
		}
		this.assertSpawnInputs = undefined;
		// Keep handles referenced until a real RPC reply. A headless host must
		// not exit mid-handshake, but a resident child must not hold it open later.
		const deadline = Date.now() + 60_000;
		let state: unknown;
		for (;;) {
			try {
				state = await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, signal);
				break;
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof RpcProtocolError || !this.alive || Date.now() >= deadline) throw error;
				await delay(250, undefined, { signal });
			}
		}
		signal.throwIfAborted();
		if (!this.alive) throw new RpcTransportError("pi RPC connection closed during startup");
		// Validate the first successful state reply, before publishing a usable client.
		const ready = this.checkedRunState(state);
		this.assertReadyCapabilities();
		this.pinSessionFile(ready);
		this.reaper?.capture();
		proc.unref();
		for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
			(stream as unknown as { unref?: () => void } | null)?.unref?.();
		}
		if (display && this.expectedSession) applyVerifiedDisplay(display, ready);
	}

	private handleClose(code: number | null, customError?: Error): void {
		if (!this.alive) return;
		this.alive = false;
		// EOF never completes a JSONL record. Release the tail before notifying listeners.
		this.stdoutDecoder.end();
		this.stdoutLine.clear();
		this.stdoutReads.length = 0;
		this.stdoutOffset = 0;
		this.childCapabilities = undefined;
		if (!this.stopping) this.reaper?.capture();
		this.uiRequestHandler = undefined;
		this.seenUIRequests.clear();
		const error = customError ?? new RpcTransportError(`pi RPC process exited (code ${code}). ${this.stderrText()}`.trim());
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
		this.askReplies.clear();
		this.pendingSteerId = undefined;
		this.activePromptId = undefined;
		const listeners = [...this.exitListeners];
		this.exitListeners.clear();
		for (const listener of listeners) {
			try {
				listener(code, customError);
			} catch (cause) {
				// A user callback must not prevent other callbacks or OS teardown.
				process.emitWarning(`pi RPC exit listener failed: ${String(cause)}`);
			}
		}
	}

	private handleData(data: string): void {
		if (!this.alive) return;
		// A handler can synchronously feed more data. Advance the shared cursor
		// before dispatch so nested reads drain the original suffix first.
		if (data) this.stdoutReads.push(data);
		while (this.alive && this.stdoutReads.length) {
			const chunk = this.stdoutReads[0];
			const start = this.stdoutOffset;
			const newline = chunk.indexOf("\n", start);
			if (newline < 0 || newline + 1 === chunk.length) {
				this.stdoutReads.shift();
				this.stdoutOffset = 0;
			} else {
				this.stdoutOffset = newline + 1;
			}

			if (newline < 0) {
				// Limit only the unterminated tail, in UTF-16 code units. An already
				// queued read may still terminate this line past the limit.
				const length = this.stdoutLine.length + (chunk.length - start);
				if (!this.stdoutReads.length && length > MAX_RPC_LINE_CHARS) {
					this.handleClose(null, new RpcFrameTooLargeError());
					this.kill();
					return;
				}
				this.stdoutLine.append(chunk.slice(start));
				continue;
			}

			const line = this.stdoutLine.finish(chunk.slice(start, newline)).trim();
			if (line) this.handleLine(line);
		}
	}

	private capabilitiesReady(): boolean {
		return !this.capabilityToken || this.childCapabilities !== undefined;
	}

	private assertReadyCapabilities(): void {
		if (!this.capabilitiesReady()) {
			throw new RpcProtocolError("Pi did not confirm its current subagent extension capabilities");
		}
	}

	private handleCapabilityNotice(text: unknown): boolean {
		if (!this.capabilityToken || typeof text !== "string") return false;
		const prefix = `${CHILD_CAPABILITY_NOTICE}${this.capabilityToken}:`;
		if (!text.startsWith(prefix)) return false;
		try {
			const { phase, generation, guard, bash } = JSON.parse(text.slice(prefix.length)) as {
				phase: unknown; generation: unknown; guard?: unknown; bash?: ChildCapabilities["bash"];
			};
			if (phase === "loading" && generation === this.capabilityGeneration + 1) {
				this.capabilityGeneration = generation;
				this.childCapabilities = undefined;
				return true;
			}
			if (phase === "replaced" && generation === this.capabilityGeneration && !this.childCapabilities) {
				// The session object changed, even if the ID and file did not. Revoke
				// pending requests and the running listener before any new events.
				this.handleClose(null, new RpcSessionMismatchError("sessionInstance", "original", "replacement"));
				this.kill();
				return true;
			}
			const validBash = this.capabilityToken.startsWith("mac:")
				? bash && ["managed-local", "external", "unavailable"].includes(bash.tool) &&
					["managed-local", "external", "extension-hook"].includes(bash.user)
				: bash === null;
			if (phase === "ready" && this.capabilityGeneration > 0 && generation === this.capabilityGeneration &&
				!this.childCapabilities && (guard === "registered" || guard === "disabled") && validBash) {
				// A fresh launch must match the parent's opt-in. On reload sample the
				// current preference again so an explicit disable remains effective.
				if (this.guardRequired(generation) !== (guard === "registered")) throw new Error("Managed deletion guard mismatch");
				this.childCapabilities = { guard, bash: bash ?? null };
				return true;
			}
		} catch { /* An invalid capability frame cannot leave an older readiness valid. */ }
		this.handleClose(null, new RpcProtocolError("Pi reported invalid subagent extension capabilities"));
		this.kill();
		return true;
	}

	private handleLine(line: string): void {
		const supervisorPid = this.windowsJob?.readReadyPid(line);
		if (supervisorPid !== undefined) {
			const ready = this.pending.get(WINDOWS_JOB_READY);
			this.pending.delete(WINDOWS_JOB_READY);
			ready?.resolve(supervisorPid);
			return;
		}
		if (this.windowsJob?.recordExitLine(line)) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const message = parsed as Record<string, unknown>;
		// These events are synthesized only from this launch's private notices.
		if (message.type === COMMAND_WORK_EVENT || message.type === REPORT_EVENT) return;

		if (message.type === "response") {
			const id = typeof message.id === "string" ? message.id : "";
			// The normal waiter can time out before Pi completes _prepareRun.
			// A late, matched response records evidence only: never wake a turn,
			// redeliver input, or turn malformed data into permission to resend.
			const reply = this.askReplies.get(id);
			if ((reply || id === this.pendingSteerId) && message.command === "prompt" && typeof message.success === "boolean") {
				const disposition = (message.data as { disposition?: unknown } | undefined)?.disposition;
				const outcome = !message.success || disposition === "handled" ? "rejected"
					: disposition === "queued" || disposition === "started" ? disposition : undefined;
				if (outcome && reply) {
					reply.outcome = outcome;
					this.askReplies.delete(id);
				}
				if (outcome && id === this.pendingSteerId) this.pendingSteerId = undefined;
			}
			const entry = this.pending.get(id);
			if (!entry) return;
			if (typeof message.success !== "boolean" || message.command !== entry.command) {
				this.failRequest(id, new RpcProtocolError(`Invalid RPC response for ${entry.command}: expected matching command and boolean success`));
				return;
			}
			this.pending.delete(id);
			if (message.success) {
				// Retire input on the ordered stdout boundary. A second frame in
				// this same chunk can run before sealPrompt's promise resumes.
				if (entry.seal && (message.data as { disposition?: unknown } | undefined)?.disposition === "handled") {
					this.inputRevoked = true;
				}
				// A reply can establish dispatch before the local stream callback fires.
				entry.observer?.onSent();
				entry.resolve(message.data);
			} else {
				entry.observer?.onPreflightRejected();
				entry.reject(new RpcCommandError(entry.command, typeof message.error === "string" ? message.error : "RPC command failed"));
			}
			return;
		}

		// Only the current run's scoped handler may retain a dialog. Responses
		// are single-use and bound to this exact process, including after teardown.
		if (message.type === "extension_ui_request" && typeof message.id === "string") {
			if (message.method === "notify") {
				if (this.handleCapabilityNotice(message.message)) return;
				if (this.radius?.receive(message.message, this.capabilitiesReady() ? this.onRadiusPayg : undefined)) return;
				const work = readCommandWork(this.capabilityToken, message.message);
				if (work) {
					// Old async callbacks must not affect the next request's preflight watchdog.
					if (work.promptId === this.activePromptId) {
						if (work.pending) this.runStartVersion++;
						for (const listener of this.listeners) listener({ type: COMMAND_WORK_EVENT, ...work });
					}
					return;
				}
			}
			if (this.seenUIRequests.has(message.id)) return;
			if (this.seenUIRequests.size >= MAX_SEEN_UI_REQUESTS) {
				const oldest = this.seenUIRequests.values().next().value;
				if (oldest !== undefined) this.seenUIRequests.delete(oldest);
			}
			this.seenUIRequests.add(message.id);
			if (message.method === "notify" && typeof message.message === "string" && message.message.startsWith(REPORT_NOTICE)) {
				// A private notification is never a dialog, even if malformed or stale.
				if (!message.id.trim() || !this.activePromptId || this.inputRevoked || !this.capabilityToken || !this.capabilitiesReady()) return;
				const report = readReport(this.capabilityToken, this.activePromptId, message.message);
				if (report) {
					for (const listener of this.listeners) listener(report);
				}
				return;
			}
			const proc = this.proc;
			let answered = false;
			const respond: RpcUIResponder = (response) => {
				if (answered || !this.alive || !proc?.stdin || this.proc !== proc ||
					proc.stdin.destroyed || proc.stdin.writableEnded) return false;
				answered = true;
				try {
					proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: message.id, ...response })}\n`);
					return true;
				} catch {
					// Child is dying; its close handler reports the failure.
					return false;
				}
			};
			try {
				if (this.uiRequestHandler?.(message, respond)) return;
			} catch {
				// A failed delegate must never turn an unrelated dialog into a hang.
			}
			respond({ cancelled: true });
			return;
		}

		// Everything else is a session event emitted as-is ({ type: "agent_end", ... }).
		if (typeof message.type === "string") {
			if (message.type === "agent_start" || message.type === "turn_start") this.runStartVersion++;
			if (PROMPT_FORWARD_EVENTS.has(message.type)) {
				this.forwardEventVersion++;
				this.lastForwardEventAt = performance.now();
			}
			const event = message as unknown as RpcEvent;
			for (const listener of this.listeners) listener(event);
		}
	}

	/** Send a command and wait for its response (matched by id). */
	send(command: Record<string, unknown>): Promise<unknown> {
		return this.sendInternal(command).promise;
	}

	private sendInternal(
		command: Record<string, unknown>, observer?: PromptDispatchObserver, receipt?: AskReplyState | "steer" | "seal",
	): { id: string; promise: Promise<unknown> } {
		const stdin = this.proc?.stdin;
		if (!stdin || !this.alive || stdin.destroyed || stdin.writableEnded) {
			return { id: "", promise: Promise.reject(new RpcTransportError("pi RPC process is not running")) };
		}
		if (!this.rpcInputReleased && (this.windowsJob || this.posixSupervisor)) {
			return { id: "", promise: Promise.reject(new RpcTransportError("pi RPC launch has not been authorized")) };
		}
		const type = typeof command.type === "string" ? command.type : "unknown";
		// Liveness probes and cancellation still work while reload invalidates
		// the previous generation. No new dispatch may use its readiness.
		if (type !== "get_state" && type !== "abort" && type !== "abort_bash") {
			try { this.assertReadyCapabilities(); }
			catch (error) { return { id: "", promise: Promise.reject(error) }; }
		}
		if (type === "prompt" && this.assertInitialPrompt) {
			try { this.assertInitialPrompt(); }
			catch (cause) {
				const detail = cause instanceof Error ? cause.message : String(cause);
				return { id: "", promise: Promise.reject(new RpcTransportError(`Cold continuation changed before its first prompt: ${detail}`, { cause })) };
			}
			this.assertInitialPrompt = undefined;
		}
		const id = `req-${++this.nextId}`;
		const promise = new Promise((resolve, reject) => {
			const pending = { command: type, resolve, reject, observer, seal: receipt === "seal" };
			this.pending.set(id, pending);
			if (receipt === "steer") this.pendingSteerId = id;
			else if (typeof receipt === "object") this.askReplies.set(id, receipt);
			const onWriteError = (cause: unknown) => {
				this.pending.delete(id);
				const detail = cause instanceof Error ? cause.message : String(cause);
				reject(new RpcTransportError(`pi RPC write failed for ${type}: ${detail}`, { cause }));
			};
			try {
				stdin.write(`${JSON.stringify({ ...command, id })}\n`, (error) => {
					if (error) onWriteError(error);
					// Merely queuing a write is not dispatch: a closed pipe can still report EPIPE.
					else if (this.pending.get(id) === pending) observer?.onSent();
				});
			} catch (error) {
				onWriteError(error);
			}
		});
		return { id, promise };
	}

	private failRequest(id: string, error: Error): void {
		const entry = this.pending.get(id);
		this.pending.delete(id);
		entry?.reject(error);
	}

	/** A timed-out or abandoned probe never leaves a pending request behind. */
	private sendWithTimeout(command: Record<string, unknown>, ms: number, unrefTimer = true, signal?: AbortSignal): Promise<unknown> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		const { id, promise } = this.sendInternal(command);
		return id ? this.boundRequest(id, promise, ms, unrefTimer, signal) : promise;
	}

	private boundRequest(id: string, promise: Promise<unknown>, ms: number, unrefTimer: boolean, signal?: AbortSignal): Promise<unknown> {
		const timer = setTimeout(() => {
			this.failRequest(id, new RpcTransportError(`RPC command timed out after ${ms}ms`));
		}, ms);
		if (unrefTimer) timer.unref();
		const onAbort = () => this.failRequest(id, new RpcTransportError("RPC state probe was abandoned"));
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		return promise.finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		});
	}

	/**
	 * Pi replies after preflight, not when it reads the prompt. State probes
	 * prove responsiveness only; a busy bit alone does not advance preflight.
	 * After a run starts, only the caller's run watchdog may retire it.
	 */
	prompt(message: string, observer?: PromptDispatchObserver): Promise<PromptReceipt> {
		if (this.capabilityToken && this.activePromptId) {
			return Promise.reject(new RpcCommandError("prompt", "The previous subagent prompt has not been sealed."));
		}
		this.inputRevoked = false;
		const previousRun = this.runStartVersion;
		let lastProgressAt = performance.now();
		let seenEvents = this.forwardEventVersion;
		this.askReplies.clear();
		const promptId = this.activePromptId = observer?.promptId ?? randomUUID();
		const text = this.capabilityToken ? framePrompt(this.capabilityToken, promptId, message) : message;
		const { id, promise } = this.sendInternal({ type: "prompt", message: text, streamingBehavior: "followUp" }, observer);
		const receipt = promise.then(requirePromptReceipt).catch(error => {
			if (this.activePromptId === promptId) this.inputRevoked = true;
			throw error;
		});
		if (!id) {
			this.activePromptId = undefined;
			return receipt;
		}
		const cancellation = new AbortController();
		const awaitingPreflight = () => this.pending.has(id) && this.runStartVersion === previousRun;
		let failures = 0;
		let warned = false;
		const observeEvents = () => {
			if (seenEvents === this.forwardEventVersion) return false;
			seenEvents = this.forwardEventVersion;
			lastProgressAt = Math.max(lastProgressAt, this.lastForwardEventAt);
			failures = 0;
			return true;
		};
		const probe = async () => {
			if (!awaitingPreflight()) return;
			const recentEvent = observeEvents();
			try {
				const reply = await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, cancellation.signal);
				if (!awaitingPreflight()) return;
				const state = this.checkedRunState(reply);
				if (this.activePromptId === promptId) this.pinSessionFile(state);
				failures = 0;
			} catch (cause) {
				if (!awaitingPreflight()) return;
				if (cause instanceof RpcSessionMismatchError) {
					this.failRequest(id, cause);
					return;
				}
				const eventDuringProbe = observeEvents();
				if (!recentEvent && !eventDuringProbe && ++failures >= MAX_PROMPT_PROBE_FAILURES) {
					this.failRequest(id, new RpcTransportError("pi RPC stopped answering while accepting a prompt", { cause }));
					return;
				}
			}
			if (!awaitingPreflight()) return;
			observeEvents();
			if (!warned && performance.now() - lastProgressAt >= PROMPT_IDLE_TIMEOUT_MS) {
				// Internal nudges and standalone callers still have a bounded wait. For an
				// initial dispatch, neither busy nor idle proves acceptance or rejection.
				// Keep matching this ID and checking the writer until real evidence arrives.
				if (!observer?.onStartUnconfirmed) {
					this.failRequest(id, new RpcPromptUnconfirmedError("Prompt not confirmed after 120s without progress; no new task will be sent on this connection."));
					return;
				}
				warned = true;
				observer.onStartUnconfirmed(cancellation.signal);
				if (!awaitingPreflight()) return;
			}
			timer = setTimeout(() => void probe(), PROMPT_PROBE_INTERVAL_MS);
		};
		let timer = setTimeout(() => void probe(), PROMPT_FIRST_PROBE_MS);
		const stopProbing = () => {
			clearTimeout(timer);
			cancellation.abort();
		};
		const offRunStart = this.onEvent(() => {
			if (this.runStartVersion === previousRun) return;
			offRunStart();
			// A pending preflight probe cannot compete with the run watchdog.
			stopProbing();
		});
		return receipt.finally(() => {
			offRunStart();
			stopProbing();
		});
	}

	/** A cancelled waiter cannot retract bytes already written. Retain only the
	 * request ID until a matched late receipt, a confirmed seal or teardown. */
	get hasPendingSteer(): boolean {
		return this.pendingSteerId !== undefined;
	}

	async steerTask(message: string, signal?: AbortSignal): Promise<"queued" | "started"> {
		signal?.throwIfAborted();
		const promptId = this.activePromptId;
		if (!promptId || !this.capabilityToken || this.inputRevoked || !this.alive || !this.capabilitiesReady()) {
			throw new RpcCommandError("prompt", "The original managed subagent prompt is not open for input.");
		}
		if (!message.trim()) throw new RpcCommandError("prompt", "Provide a non-blank task supplement.");
		if (this.hasPendingSteer) throw new RpcTransportError("Previous supplement receipt unknown. Do not resend.");

		// Native prompt preflight chooses queue vs wake atomically. Never retry the
		// write or turn it into a follow-up root when the task has just closed.
		const { id, promise } = this.sendInternal({
			type: "prompt", streamingBehavior: "steer",
			message: frameTaskSteer(this.capabilityToken, promptId, message),
		}, undefined, "steer");
		try {
			const data = await (id ? this.boundRequest(id, promise, PROMPT_IDLE_TIMEOUT_MS, true, signal) : promise);
			const { disposition } = requirePromptReceipt(data);
			if (disposition !== "handled") return disposition;
		} catch (error) {
			if (!id || error instanceof RpcCommandError) {
				throw new RpcCommandError("prompt", "Task supplement was not accepted by the original prompt.");
			}
			throw new RpcTransportError("Task supplement receipt unknown. Do not resend.");
		}
		throw new RpcCommandError("prompt", "Task supplement was handled without model delivery.");
	}

	get hasPendingAskReply(): boolean {
		// An unresolved write may still start the old task after a soft abort.
		return this.askReplies.size !== 0;
	}

	/** A reply is input to the current prompt, not an RPC root. In particular it
	 * must not replace activePromptId, open a new task scope, or change the
	 * followUp behavior of ordinary dispatches. Pi chooses queue vs wake atomically. */
	async replyToAsk(
		promptId: string, card: AskCard, answer: string, state: AskReplyState = {},
	): Promise<AskReceipt> {
		if (!this.askChannel || this.inputRevoked || this.activePromptId !== promptId) {
			state.outcome = "rejected";
			throw new Error("The original subagent prompt is no longer active.");
		}
		const reply = askReplyPrompt(ASK_SUPERVISOR, card, answer);
		const message = this.capabilityToken ? framePrompt(this.capabilityToken, promptId, reply.message) : reply.message;
		const { id, promise } = this.sendInternal({ ...reply, message }, undefined, state);
		if (!id) state.outcome = "rejected"; // The transport never attempted a write.
		try {
			const data = await (id ? this.boundRequest(id, promise, PROMPT_IDLE_TIMEOUT_MS, true) : promise);
			return requireAskReceipt(data);
		} catch (error) {
			if (error instanceof RpcCommandError) throw new RpcCommandError("prompt", "Ask reply preflight rejected.");
			if (id && !state.outcome) throw new RpcTransportError("The Ask reply is still awaiting confirmation.");
			throw error;
		}
	}

	/** Seal only the authenticated prompt scope, not arbitrary extension activity.
	 * This private RPC is consumed by observeCommandWork without starting a turn. */
	async sealPrompt(promptId: string, signal?: AbortSignal): Promise<boolean> {
		if (!this.capabilityToken || !this.activePromptId) return true;
		if (this.activePromptId !== promptId) throw new RpcProtocolError("Subagent prompt changed before sealing");
		signal?.throwIfAborted();
		const { id, promise } = this.sendInternal({
			type: "prompt", message: framePromptSeal(this.capabilityToken, promptId),
		}, undefined, "seal");
		const data = await (id ? this.boundRequest(id, promise, STATE_TIMEOUT_MS, false, signal) : promise);
		const receipt = requirePromptReceipt(data);
		if (receipt.disposition === "queued") return false;
		if (receipt.disposition !== "handled" || this.activePromptId !== promptId) {
			throw new RpcProtocolError("Pi did not confirm the original subagent prompt seal");
		}
		this.activePromptId = undefined;
		this.askReplies.clear();
		if (this.pendingSteerId) {
			this.failRequest(this.pendingSteerId, new RpcTransportError("Prompt sealed before supplement confirmation."));
			this.pendingSteerId = undefined;
		}
		return true;
	}

	/** A supervising caller must not mistake a rejected RPC command for a successful abort. */
	abort(): Promise<unknown> {
		this.inputRevoked = true;
		if (this.pendingSteerId) this.failRequest(this.pendingSteerId, new RpcTransportError("Subagent task aborted."));
		return this.send({ type: "abort" });
	}

	/** Pi's abort waits for idle but leaves both input queues intact. A valid
	 * clear_queue receipt also covers custom steers absent from get_state. */
	async clearQueue(): Promise<void> {
		const data = await this.send({ type: "clear_queue" }) as { steering?: unknown; followUp?: unknown } | undefined;
		if (![data?.steering, data?.followUp].every(items => Array.isArray(items) && items.every(item => typeof item === "string"))) {
			throw new RpcProtocolError("Pi did not confirm clearing the subagent input queues");
		}
	}

	/** A replacement session can be perfectly responsive while the original
	 * prompt scope will never close. Authenticate the probe we already made. */
	private checkedRunState(reply: unknown): RpcState {
		const state = requireRunState(reply);
		if (this.expectedSession) assertSession(state, this.expectedSession);
		return state;
	}

	/** Commit only after the caller has accepted the reply, including any explicit
	 * history or idle requirement. Pi can assign the path before the first flush. */
	private pinSessionFile({ sessionFile }: RpcState): void {
		const expected = this.expectedSession;
		if (!expected || expected.file !== undefined) return;
		// Liveness probes still run during reload, but cannot establish a binding then.
		if (!this.alive || !this.capabilitiesReady()) return;
		if (typeof sessionFile === "string" && path.isAbsolute(sessionFile)) expected.file = sessionFile;
	}

	/** Bounded liveness probe: settlement is not proof that the prompt's command
	 * or extension work has returned or that all queued work has drained. */
	async getState(): Promise<RpcState> {
		const active = this.activePromptId;
		const reply = await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS);
		// Standalone diagnostic probes must neither bind nor change a writer.
		if (!active || active !== this.activePromptId) return requireRunState(reply);
		const state = this.checkedRunState(reply);
		this.pinSessionFile(state);
		return state;
	}

	/** Return the verified writer's reported file from the same RPC reply; do not probe twice. */
	async verifySession(
		expected: RpcExpectedSession, signal?: AbortSignal, display?: SessionDisplay, requireIdle = false,
	): Promise<string | undefined> {
		// A rejected command may have bypassed normal settlement. Seal it before
		// the warm check, while the previous mailbox is still intact.
		if (requireIdle && this.activePromptId && !(await this.sealPrompt(this.activePromptId, signal))) {
			throw new RpcTransportError("The previous subagent prompt still has pending work; retry continuation later.");
		}
		const state = this.checkedRunState(await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, signal));
		signal?.throwIfAborted();
		if (!this.alive) throw new RpcTransportError("pi RPC connection closed during session verification");
		this.assertReadyCapabilities();
		assertSession(state, expected);
		if (requireIdle && (state.isStreaming || state.isCompacting || state.pendingMessageCount > 0)) {
			throw new RpcTransportError("The subagent writer is still busy; retry continuation later.");
		}
		this.pinSessionFile(state);
		if (display) applyVerifiedDisplay(display, state);
		return state.sessionFile;
	}

	hasConfirmedExit(): boolean {
		return this.reaper?.hasConfirmedExit() ?? true;
	}

	/** Pi 1.11 awaits runtime disposal (including retired credential writes)
	 * on stdin EOF. Spend part of the existing stop budget before escalating;
	 * stream closure is never a replacement for a verified tree drain. */
	private async endRpc(proc: ChildProcess): Promise<number> {
		const stdin = proc.stdin;
		if (!stdin || stdin.destroyed || stdin.writableEnded || proc.exitCode !== null || proc.signalCode !== null) return 0;
		const start = performance.now();
		await new Promise<void>(resolve => {
			const done = () => {
				clearTimeout(timer);
				proc.off("exit", done);
				stdin.off("error", done);
				resolve();
			};
			// Leave the native POSIX supervisor its 1.5s signal grace within
			// the parent's 2s window, plus a polling margin.
			const timer = setTimeout(done, 400);
			proc.once("exit", done);
			stdin.once("error", done);
			try { stdin.end(); } catch { done(); }
		});
		return Math.min(400, Math.ceil(performance.now() - start));
	}

	/** Revoke RPC immediately, then wait for verified OS cleanup. Failure rejects. */
	async stopAndConfirm(): Promise<void> {
		if (!this.stopping) {
			const reaper = this.reaper;
			reaper?.capture();
			const proc = this.alive && this.rpcInputReleased ? this.proc : null;
			if (proc) void this.abort().catch(() => undefined);
			// Publish the operation before notifying exit listeners, which may
			// themselves request teardown. A later stream close cannot cancel it.
			this.stopping = Promise.resolve().then(async () => {
				let elapsed = 0;
				try { if (proc) elapsed = await this.endRpc(proc); }
				finally { await reaper?.stop(elapsed); }
			}).then(
				() => { this.stopFailure = undefined; },
				(error: unknown) => { throw this.recordStopFailure(error); },
			).finally(() => { this.stopping = undefined; });
			this.startup?.abort(new RpcTransportError("pi RPC startup was stopped"));
			this.handleClose(null);
		}
		return this.stopping;
	}

	private recordStopFailure(cause: unknown): Error {
		const detail = cause instanceof Error ? cause.message : String(cause);
		return this.stopFailure = new Error(`pi RPC process cleanup failed: ${detail}`, { cause });
	}

	/** Compatibility for callbacks that cannot await; use stopAndConfirm() when possible. */
	kill(): void {
		if (this.stopping) return;
		void this.stopAndConfirm().catch((error: Error) => process.emitWarning(error));
	}

	/** Force and confirm during shutdown. Returns an Error on failure, without
	 * throwing through legacy exit callbacks; the error is also in stderrText(). */
	killSync(): Error | undefined {
		this.startup?.abort(new RpcTransportError("pi RPC startup was stopped"));
		try {
			this.reaper?.force();
			this.stopFailure = undefined;
		} catch (error) {
			this.recordStopFailure(error);
		}
		const failure = this.stopFailure;
		this.handleClose(null);
		return failure;
	}
}
