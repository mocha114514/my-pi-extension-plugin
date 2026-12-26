import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	COMPACTION_REQUEST, compactionIdentity, matchesCompaction,
	type CompactionClaim, type CompactionRequest, type CompactionSignal,
} from "../../../shared/compaction-request.ts";
import { bindReportEmission, readReportSignal, type ReportEmissionPort, type ReportSignal } from "../reports/emission.ts";
import { takeManagedReceiver } from "../reports/managed.ts";
import type { WorkerReportReceiver } from "../reports/receiver.ts";
import { registerQueueWithdrawal } from "./withdrawal.ts";
import { installWorkerTaskQueue } from "./runtime.ts";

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

function bindRequests(pi: ExtensionAPI, ctx: ExtensionContext, binding: Binding, reserve: () => ReservedReport) {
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
	const detach = pi.events.on(COMPACTION_REQUEST, value => {
		const signal = value as CompactionSignal;
		const request = signal?.request;
		if (!request) return;
		// A manager can change headers before the next bind. Only the exact
		// original request may release that reservation, never start a new run.
		if (signal.kind === "cancelled") return finish(request, signal.reason);
		if (!matchesCompaction(owner, ctx) || !matchesCompaction(request, ctx)) return;
		if (signal.kind === "accepted") {
			if (active || typeof signal.claim !== "function") return;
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
		if (!active) return;
		const { request, claim } = active;
		claim.cancel();
		// Once taken, the callback belongs to this binding, not the publisher.
		finish(request, "aborted");
	};
	return {
		// After take(), only this exact hold owns the asynchronous preflight.
		get pending() { return !!active; },
		retains: (next: ExtensionContext) => !!active && matchesCompaction(owner, next),
		cancel,
		withdrawn(nonce: string) {
			if (active?.hold.starting) active.hold.markWithdrawal(nonce);
			else cancel();
		},
		dispose() {
			detach();
			binding.dispose();
			cancel();
		},
	};
}

/** RPC message bodies do not identify the source queue. Tag the original objects
 * in the worker, before their identity disappears at the JSON transport. */
export function registerWorkerTaskBoundaries(
	pi: ExtensionAPI,
	reportPort?: ((ctx: ExtensionContext) => ReportEmissionPort | undefined) | WorkerReportReceiver,
	readInstanceId?: () => string | undefined,
): void {
	const queue = installWorkerTaskQueue(!!reportPort);
	let receiver: ReturnType<WorkerReportReceiver["bind"]> | undefined;
	let reports: ReturnType<typeof bindReportEmission> | undefined;
	let requests: ReturnType<typeof bindRequests> | undefined;
	pi.on("session_start", (_event, ctx) => {
		// Rebinding the UI does not replace a live reservation. Pi resolves
		// ctx.ui lazily; the separate withdrawal listener still renews its token.
		receiver?.dispose();
		receiver = undefined;
		if (requests?.retains(ctx)) return;
		requests?.dispose();
		const binding = queue.configure(ctx) && pi.events && queue.bindCompactionQueue(ctx);
		requests = binding ? bindRequests(pi, ctx, binding, () => ({
			attach: receiver?.reserve(), stop: reports?.reserveStop(),
		})) : undefined;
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
				port.ready();
				return { admit, current: () => queue.reportSession(ctx)?.transport === target.transport };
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
		reports?.unidentifiedDelivery();
		receiver?.branch();
		requests?.cancel();
	});
	pi.on("session_shutdown", () => {
		receiver?.dispose();
		receiver = undefined;
		reports?.dispose();
		reports = undefined;
		requests?.dispose();
		requests = undefined;
	});
	registerQueueWithdrawal(pi, (ctx, nonce) => {
		const removed = queue.withdraw(ctx, receiver?.withdrawn);
		requests?.withdrawn(nonce);
		return removed;
	});
	pi.on("input", (_event, ctx) => { queue.configure(ctx); });
	pi.on("before_agent_start", (_event, ctx) => { queue.configure(ctx); });
	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "user") return;
		if (!queue.configure(ctx)) {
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
}
