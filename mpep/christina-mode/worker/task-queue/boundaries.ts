import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindSubagentSources } from "../../../shared/subagent-continuation.ts";
import {
	COMPACTION_REQUEST, bindNativeSupplement, compactionIdentity, matchesCompaction,
	type CompactionClaim, type CompactionRequest, type CompactionSignal,
} from "../../../shared/compaction-request.ts";
import { bindReportEmission, readReportSignal, type ReportEmissionPort, type ReportSignal } from "../reports/emission.ts";
import { takeManagedReceiver } from "../reports/managed.ts";
import { watchReportBranch } from "../reports/ownership.ts";
import type { WorkerReportReceiver } from "../reports/receiver.ts";
import { registerQueueWithdrawal } from "./withdrawal.ts";
import { installWorkerTaskQueue, type ContinuationNotice, type ContinuationResult } from "./runtime.ts";

export const TASK_BOUNDARY_PREFIX = "MPEP_CHRISTINA_TASK_BOUNDARY:";

type Phase = "accepted" | "resume" | "continued" | "aborted" | "failed";
export type WorkerTaskBoundary = { sessionId: string } & (
	| { kind: "start" | "followUp"; report?: ReportSignal }
	| { kind: "compaction"; requestId: number; phase: Phase; report?: ReportSignal }
);

export function decodeWorkerTaskBoundary(message: string): WorkerTaskBoundary | undefined {
	if (!message.startsWith(TASK_BOUNDARY_PREFIX) || message.length > TASK_BOUNDARY_PREFIX.length + 1024) return;
	try {
		const { kind, sessionId, requestId, phase, report } = JSON.parse(message.slice(TASK_BOUNDARY_PREFIX.length));
		if (typeof sessionId !== "string" || !sessionId.length || sessionId.length > 256 || /[\s\x00-\x1f\x7f]/u.test(sessionId)) return;
		if (kind === "followUp" && report !== undefined) {
			const signal = readReportSignal(report);
			return signal ? { kind, sessionId, report: signal } : undefined;
		}
		if (kind === "start" || kind === "followUp") return { kind, sessionId };
		if (kind === "compaction" && Number.isSafeInteger(requestId) && requestId > 0 &&
			(phase === "accepted" || phase === "resume" || phase === "continued" || phase === "aborted" || phase === "failed")) {
			if (report !== undefined && (phase === "aborted" || phase === "failed")) {
				const signal = readReportSignal(report);
				if (signal && signal.state !== "waiting") return { kind, sessionId, requestId, phase, report: signal };
			}
			return { kind, sessionId, requestId, phase };
		}
	} catch { /* Invalid internal notices are not worker logs. */ }
}

function notify(ctx: ExtensionContext, boundary: WorkerTaskBoundary): void {
	ctx.ui.notify(TASK_BOUNDARY_PREFIX + JSON.stringify(boundary), "info");
}

type Binding = NonNullable<ReturnType<ReturnType<typeof installWorkerTaskQueue>["bindCompactionQueue"]>>;

/** Only the live worker may reserve the original notice. The other end of the
 * RPC pipe needs a serial and outcome, never the notice or a session object. */
interface ReservedReport {
	attach?: (message: object) => void;
	stop?: (phase: "aborted" | "failed") => ReportSignal | undefined;
}

type NativeReport = NonNullable<ReturnType<ReturnType<typeof bindReportEmission>["reserveNative"]>>;

function bindRequests(
	pi: ExtensionAPI, ctx: ExtensionContext, binding: Binding, reserve: () => ReservedReport,
	reserveNative: (assistant: object) => (NativeReport & { attach(message: object): void }) | undefined,
) {
	const owner = compactionIdentity(ctx);
	let active: {
		request: CompactionRequest;
		claim: CompactionClaim;
		hold: NonNullable<ReturnType<Binding["hold"]>>;
		report: ReservedReport;
	} | undefined;
	const finish = (request: CompactionRequest, phase: Exclude<Phase, "accepted">) => {
		if (active?.request !== request) return;
		const { hold, report } = active;
		active = undefined;
		hold.release();
		const signal = (phase === "aborted" || phase === "failed") && matchesCompaction(owner, ctx)
			? report.stop?.(phase) : undefined;
		notify(ctx, {
			kind: "compaction", sessionId: request.sessionId, requestId: hold.requestId, phase,
			...(signal ? { report: signal } : {}),
		});
	};
	// Only the publisher selecting a real supplement can offer its original
	// turn here. The observer handoff has neither that turn nor a claim.
	let native: ReturnType<Binding["supplement"]>;
	const detachNative = bindNativeSupplement(ctx, (request, assistant) => {
		const current = () => matchesCompaction(owner, ctx) && matchesCompaction(request, ctx);
		if (active || native || !current()) return;
		const report = reserveNative(assistant);
		if (!report) return;
		const announce = (requestId: number, phase: Phase, signal?: ReportSignal) => {
			// Losing a UI hint cannot cancel a selected prompt or break a
			// competing submission. Publication itself is independent of RPC.
			try {
				notify(ctx, {
					kind: "compaction", sessionId: request.sessionId, requestId, phase,
					...(signal ? { report: signal } : {}),
				});
			} catch { /* The original owner can still collect its mailbox. */ }
		};
		const hold = binding.supplement(() => current() && report.parked(), report.attach, result => {
			if (!hold || native !== hold) return;
			native = undefined;
			if (!current()) return;
			// "failed" ends the submission reservation, not the successful
			// native compaction. Only the sealed report determines its outcome.
			if (result === "aborted" || result === "failed") {
				const signal = report.stop(result === "aborted" ? "aborted" : "length");
				return announce(hold.requestId, result, signal);
			}
			// Only a superseding input fenced out our own start. On loss
			// of evidence release the reservation without deciding the task.
			if (result === "continued") report.stop("length");
			announce(hold.requestId, result === "resume" ? "resume" : "continued");
		});
		if (!hold) return;
		native = hold;
		announce(hold.requestId, "accepted");
		return hold.submit;
	});
	const detach = pi.events.on(COMPACTION_REQUEST, value => {
		const signal = value as CompactionSignal;
		const request = signal?.request;
		if (!request) return;
		// A manager can change headers before the next bind. Only the exact
		// original request may release that reservation, never start a new run.
		if (signal.kind === "cancelled") return finish(request, signal.reason);
		if (!matchesCompaction(owner, ctx) || !matchesCompaction(request, ctx)) return;
		if (signal.kind === "accepted") {
			if (active || native || typeof signal.claim !== "function") return;
			const hold = binding.hold();
			if (!hold) return;
			const claim = signal.claim(hold.onlyDeferred);
			if (!claim) return hold.release();
			active = { request, hold, claim, report: reserve() };
			notify(ctx, { kind: "compaction", sessionId: request.sessionId, requestId: hold.requestId, phase: "accepted" });
		} else if (active?.request === request) {
			if (signal.kind !== "resume") return;
			const text = active.claim.take();
			if (text !== undefined) active.hold.resume(text, result => finish(request, result), active.report.attach);
		}
	});
	const cancel = () => {
		native?.dispose();
		if (!active) return;
		const { request, claim } = active;
		claim.cancel();
		// Once taken, the callback belongs to this binding, not the publisher.
		finish(request, "aborted");
	};
	return {
		// After take(), only this exact hold owns the asynchronous preflight.
		get pending() { return !!active || !!native; },
		supersede() { native?.supersede(); },
		retains: (next: ExtensionContext) => !!active && matchesCompaction(owner, next),
		cancel,
		withdrawn(nonce: string) {
			if (native) return native.withdrawn(nonce);
			if (active?.hold.starting) active.hold.markWithdrawal(nonce);
			else cancel();
		},
		dispose() {
			detach();
			detachNative();
			binding.dispose();
			cancel();
		},
	};
}

type Queue = ReturnType<typeof installWorkerTaskQueue>;
type ReportTarget = NonNullable<ReturnType<Queue["reportSession"]>>;

/** The SDK can share a registry or manager across runners. Resolve every
 * context through the same live RPC transport, not its idle boolean. */
function observeOrigins(queue: Queue, target: ReportTarget, ctx: ExtensionContext, remember: (token: object) => boolean) {
	const session = target.session as unknown as AgentSession;
	const manager = ctx.sessionManager;
	const runner = session.extensionRunner;
	const current = (context: ExtensionContext) => {
		const live = queue.reportSession(context);
		return live?.session === target.session && live.agent === target.agent && live.transport === target.transport &&
			session.extensionRunner === runner && context.sessionManager === manager && session.sessionManager === manager;
	};
	if (!runner || !current(ctx)) return;
	const reader = bindSubagentSources(session, context => current(context) ? session : undefined, remember);
	if (!reader) return;
	const branch = watchReportBranch(manager);
	if (!branch) {
		reader.dispose();
		return;
	}
	return {
		read: reader.read,
		connect: reader.connect,
		settling: () => Reflect.get(session, "_isEmittingAgentSettled") === true ||
			Reflect.get(session, "_promptPreflightCount") !== 0,
		current: (next: ExtensionContext) => current(next) && branch.current(),
		pin: branch.pin,
		dispose() { reader.dispose(); branch.dispose(); },
	};
}

export type RunContinuation = (
	guards: readonly object[], notice: ContinuationNotice, signal?: AbortSignal,
) => Promise<ContinuationResult>;

/** Pi's extension factory must not return the private eligibility query. */
export function registerWorkerTaskBoundaries(pi: ExtensionAPI): void {
	installWorkerTaskBoundaries(pi);
}

/** RPC message bodies do not identify the source queue. Tag the original objects
 * in the worker, before their identity disappears at the JSON transport.
 * The returned query checks whether a normal final now could be reported;
 * it neither reserves delivery nor exposes the worker's private assignment. */
export function installWorkerTaskBoundaries(
	pi: ExtensionAPI,
	reportPort?: ((ctx: ExtensionContext) => ReportEmissionPort | undefined) | WorkerReportReceiver,
	readInstanceId?: () => string | undefined,
	connect?: (run: RunContinuation) => void,
): (ctx: ExtensionContext) => boolean {
	const queue = installWorkerTaskQueue(!!reportPort);
	let receiver: ReturnType<WorkerReportReceiver["bind"]> | undefined;
	let reports: ReturnType<typeof bindReportEmission> | undefined;
	let requests: ReturnType<typeof bindRequests> | undefined;
	let continuation: Binding["continuation"] | undefined;
	const run: RunContinuation = (guards, notice, signal) => {
		if (!continuation || !receiver || !reports) return Promise.resolve("unavailable");
		return continuation.run(receiver, reports, guards, notice, signal);
	};
	pi.on("session_start", (_event, ctx) => {
		// Rebinding the UI does not replace a live reservation. Pi resolves
		// ctx.ui lazily; the separate withdrawal listener still renews its token.
		if (receiver?.retains(ctx)) return;
		receiver?.dispose();
		receiver = undefined;
		if (requests?.retains(ctx)) return;
		requests?.dispose();
		continuation = undefined;
		const binding = queue.configure(ctx) && pi.events && queue.bindCompactionQueue(ctx);
		requests = binding ? bindRequests(pi, ctx, binding, () => ({
			attach: receiver?.reserve(), stop: reports?.reserveStop(),
		}), assistant => {
			const attach = receiver?.reserve();
			const report = attach && reports?.reserveNative(assistant);
			if (report) return { ...report, attach };
		}) : undefined;
		// No negotiation means no interception. Never advertise on a partial
		// queue binding or before the real RPC emitter is protected.
		reports?.dispose();
		reports = undefined;
		if (!binding) return;
		let source = reportPort;
		if (!source && readInstanceId) {
			const managed = queue.reportSession(ctx);
			if (managed) source = takeManagedReceiver(managed.session, readInstanceId);
		}
		if (!source) return;
		if (typeof source !== "function") {
			const holds = { answers: binding.answers, compaction: () => !!requests?.pending };
			receiver = source.bind(ctx, holds, port => {
				const target = queue.reportSession(ctx);
				if (!target || reports) return;
				const admit = binding.reportAdmission();
				if (!admit) return;
				reports = bindReportEmission(target, port);
				continuation = binding.continuation;
				port.ready();
				return {
					admit,
					run: !reportPort && readInstanceId ? run : undefined,
					current: () => queue.reportSession(ctx)?.transport === target.transport,
					observeSources: remember => observeOrigins(queue, target, ctx, remember),
				};
			});
		} else {
			const target = ctx.isIdle() && queue.reportSession(ctx);
			const port = target && source(ctx);
			if (target && port) {
				reports = bindReportEmission(target, port);
				port.ready();
			}
		}
	});
	pi.on("session_tree", () => {
		continuation?.preempt();
		reports?.unidentifiedDelivery();
		receiver?.branch();
		requests?.cancel();
	});
	pi.on("session_shutdown", () => {
		continuation = undefined;
		receiver?.dispose();
		receiver = undefined;
		reports?.dispose();
		reports = undefined;
		requests?.dispose();
		requests = undefined;
	});
	registerQueueWithdrawal(pi, (ctx, nonce) => {
		continuation?.preempt();
		const removed = queue.withdraw(ctx, receiver?.withdrawn);
		requests?.withdrawn(nonce);
		return removed;
	});
	pi.on("input", (_event, ctx) => {
		requests?.supersede();
		queue.configure(ctx);
	});
	pi.on("agent_start", () => { requests?.supersede(); });
	pi.on("before_agent_start", (_event, ctx) => { queue.configure(ctx); });
	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "user") return;
		if (!queue.configure(ctx)) {
			receiver?.unidentified();
			reports?.unidentifiedDelivery();
			return;
		}
		const delivery = queue.delivery(event.message);
		if (delivery === "steer") {
			receiver?.steered(event.message);
			reports?.continueTask();
			return;
		}
		const kind = delivery ?? "start";
		const report = reports?.deliver(event.message, kind);
		const boundary: WorkerTaskBoundary = {
			kind,
			sessionId: ctx.sessionManager.getSessionId(),
			...(report ? { report } : {}),
		};
		notify(ctx, boundary);
	});

	// Direct test hosts may observe the same adapter without a managed launch.
	connect?.(run);

	// Resolve the caller through the live RPC session, not a session ID or
	// a cached answer. Neither an idle probe nor a queued prompt is a take.
	return ctx => {
		if (!reports) return false;
		try {
			const target = queue.reportSession(ctx);
			return !!target && reports.canAutoReport(target);
		} catch { return false; }
	};
}
