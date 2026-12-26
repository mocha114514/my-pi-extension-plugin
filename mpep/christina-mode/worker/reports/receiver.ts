import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withReportFile } from "../../storage/report-files.ts";
import { mailboxFile, reportIdentity, reportSlotPin, type ReportIdentity } from "../../storage/report-mailbox.ts";
import type { bindAskHandoff } from "../task-queue/ask-handoff.ts";
import type { Admit } from "./admission.ts";
import type { ReportAssignment, ReportEmissionPort } from "./emission.ts";
import {
	openFrame, protect, reportBindingKey, REPORT_NOTICE, REPORT_PROBE, REPORT_PROMPT,
	type ReportHello, type ReportInstruction, type ReportReceipt,
} from "./protocol.ts";
import { observeRpcInput } from "./rpc-input.ts";

interface WorkerOwner extends Pick<ReportEmissionPort, "slot" | "entry"> {
	/** Independent local witness from the original managed launch and tree binding. */
	instanceId(): string | undefined;
	archive?: string;
}

type Activation = { admit: Admit; current(): boolean };
type Delivery = { assignment: ReportAssignment } & (
	| { kind: "task"; id: string }
	| { kind: "answer"; questionId: string }
	| { kind: "compaction" }
);

type Holds = {
	answers?: ReturnType<typeof bindAskHandoff>;
	compaction(): boolean;
};

/** Created once by the managed bootstrap, not by a model-visible extension
 * command. No attachment to real stdio or production enablement by default. */
export function workerReportReceiver(stream: Readable, launch: Buffer, owner: WorkerOwner) {
	const input = observeRpcInput(stream);
	let negotiated = false;
	function bind(ctx: ExtensionContext, holds: Holds, activate: (port: ReportEmissionPort) => Activation | undefined) {
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const instanceId = owner.instanceId();
		let closed = false;
		let lastRequest = 0;
		// Several already queued follow-ups can run before the next RPC arrives.
		// Remember only report IDs that actually lost unanswered cards, never
		// grants, questions or reply text. A missing assignment alone proves nothing.
		const expiredAskReports = new Set<string>();
		let active: ReportAssignment | undefined;
		let currentId: string | undefined;
		let parked = false;
		let binding: { hello: ReportHello; key: Buffer; target: Activation } | undefined;
		let deliveries = new WeakMap<object, Delivery>();
		const valid = () => !closed && !!instanceId && owner.instanceId() === instanceId &&
			manager === ctx.sessionManager && manager.getSessionId() === sessionId;
		const current = () => valid() && !!binding?.target.current() && input.current();
		const matches = (identity: ReportIdentity) => identity.sessionId === sessionId && identity.instanceId === instanceId &&
			identity.workerId === binding?.hello.workerId && identity.storageKey === binding.hello.storageKey &&
			identity.mainSessionId === binding.hello.mainSessionId;

		function notify(receipt: ReportReceipt) {
			if (!binding || closed) return;
			try { ctx.ui.notify(REPORT_NOTICE + protect(binding.key, "receipt", receipt), "info"); }
			catch { /* No receipt is not evidence of a withdrawal or delivery. */ }
		}

		function retireAssignment() {
			if (active && holds.answers?.unanswered) expiredAskReports.add(active.identity.reportId);
			active = undefined;
		}

		function take(message: object) {
			const delivery = deliveries.get(message);
			deliveries.delete(message);
			if (!delivery || !valid() || (delivery.kind !== "task" && delivery.assignment !== active) ||
				(delivery.kind === "answer" && !holds.answers?.answered(delivery.questionId))) {
				active = currentId = undefined;
				return;
			}
			// A parked Ask can be replaced without another settlement verdict.
			if (delivery.kind === "task") retireAssignment();
			active = delivery.assignment;
			parked = false;
			currentId = active.identity.reportId;
			if (delivery.kind === "task") {
				holds.answers?.beginReport();
				notify({ kind: "taken", id: delivery.id, reportId: active.identity.reportId });
			}
			return active;
		}

		function open(id: string, encoded: unknown) {
			if (negotiated || !input.current() || !valid() || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error();
			const hello = openFrame(launch, "open", encoded) as ReportHello;
			if (hello.sessionId !== sessionId || hello.instanceId !== instanceId || !hello.challenge ||
				hello.archive !== owner.archive) throw new Error();
			// Prove the intended slot against local physical storage before
			// offering anything. The foreground never supplies a directory.
			reportSlotPin(owner.slot, reportIdentity({ ...hello, reportId: hello.challenge }));
			const key = reportBindingKey(launch, hello);
			let protectedOutput = false;
			const target = activate({
				slot: owner.slot, take,
				// A detached pipe must not prevent a previously admitted worker
				// from making a durable result. Transport is required on admission.
				current: id => valid() && matches(id) && id.reportId === currentId,
				verdict(_id, boundary, outcome) {
					// Same precedence as WorkerActivity.recordSettlement and
					// handleTaskBoundary: never turn unanswered text into output.
					// A confirmed abort stops a reservation; an error also ends Ask.
					const waiting = (holds.compaction() && outcome !== "aborted") ||
						(outcome === "completed" && holds.answers?.unanswered);
					parked = !!waiting && boundary === "settled";
					if (!parked) retireAssignment();
					return waiting ? "waiting" : "terminal";
				},
				entry: owner.entry,
				ready() { protectedOutput = true; },
			});
			if (!protectedOutput || !target || !target.current()) throw new Error();
			binding = { hello, key, target };
			negotiated = true;
			return protect(key, "ready:" + id, { ready: true, archive: owner.archive });
		}

		function dispatch(id: string, frame: unknown, forward: (line: string) => void) {
			const sequence = Number(id.slice(4));
			if (!binding || !current() || !Number.isSafeInteger(sequence) || id !== "req-" + sequence || sequence <= lastRequest) {
				throw new Error();
			}
			const { key } = binding;
			const { grant, resume, message, streamingBehavior } = openFrame(key, id, frame) as ReportInstruction;
			if (typeof message !== "string" || (streamingBehavior !== "steer" && streamingBehavior !== "followUp")) throw new Error();

			if (grant === undefined && streamingBehavior === "steer" && resume &&
				typeof resume.questionId === "string" && resume.questionId.trim() && expiredAskReports.has(resume.reportId)) {
				// Consume the authenticated sequence before re-entering the reader.
				// Admission checks synchronously before calling Pi's original prompt.
				// Let Pi emit its normal correlated failure, without passing the answer
				// or any private fields to the reader. Never do this in a catch block:
				// a failed forward may already have handed the request to Pi.
				lastRequest = sequence;
				const reject = () => { throw new Error("The original Christina worker question is no longer active."); };
				return binding.target.admit({ mode: streamingBehavior, check: reject, attach: reject, unused() {} },
					() => forward(JSON.stringify({ type: "prompt", id, message: "", streamingBehavior }) + "\n"));
			}

			const assignment = grant ? { grant, identity: reportIdentity(grant.identity) } : active;
			if (!assignment || !matches(assignment.identity)) throw new Error();
			const { identity } = assignment;
			const { reportId } = identity;
			if (grant) {
				if (resume !== undefined || grant.version !== 1 || typeof grant.key !== "string" || !/^[a-f0-9]{64}$/.test(grant.key)) {
					throw new Error();
				}
			} else if (resume?.reportId !== reportId || streamingBehavior !== "steer" || !holds.answers?.ownsQuestion(resume.questionId)) {
				throw new Error();
			}

			// The sequence only rejects replay. Identity comes from the sealed
			// request, its own callback and the exact object created by Pi.
			lastRequest = sequence;
			// The manager serializes instructions through their ACKs. Once another
			// authorized instruction gets here, any earlier in-flight answer is
			// covered by the sequence fence. Do not retain a session-long history.
			expiredAskReports.clear();
			const unused = () => { if (grant) notify({ kind: "unused", id, reportId }); };
			binding.target.admit({
				mode: streamingBehavior, unused,
				check() {
					try {
						if (!current() || binding?.key !== key ||
							(resume && (assignment !== active || !holds.answers?.ownsQuestion(resume.questionId)))) {
							throw new Error();
						}
						// The preflight can outlive a slot replacement. Validate the
						// original descriptor again at the actual start/queue write.
						const ticket = assignment.grant;
						if (ticket.slotPin !== reportSlotPin(owner.slot, identity)) throw new Error();
						withReportFile(mailboxFile(owner.slot, identity), ticket.filePin, false, (_fd, size) => {
							if (grant && size) throw new Error();
						});
					} catch { throw new Error("Worker report request expired."); }
				},
				attach(object, path) {
					if (path === "steer" && grant) return unused();
					if (resume && path === "start" && !parked) throw new Error("The original report is not parked.");
					deliveries.set(object, resume
						? { kind: "answer", assignment, questionId: resume.questionId }
						: { kind: "task", assignment, id });
				},
			}, () => forward(JSON.stringify({ type: "prompt", id, message, streamingBehavior }) + "\n"));
		}

		const detach = input.bind((command, forward) => {
			if (command.type === "get_state" && REPORT_PROBE in command && typeof command.id === "string") {
				// Pi echoes its opaque correlation value unchanged. Return proof
				// atomically with the native state, never as a separate readiness hint.
				let proof = "refused";
				try { proof = open(command.id, command[REPORT_PROBE]); } catch { /* Incompatible or stale. */ }
				const id = REPORT_NOTICE + command.id + ":" + proof;
				forward(JSON.stringify({ type: "get_state", id }) + "\n");
				return true;
			}
			if (command.type === REPORT_PROMPT) {
				try { if (typeof command.id === "string") dispatch(command.id, command.frame, forward); }
				catch { /* Never echo the envelope or manufacture a prompt ACK. */ }
				return true;
			}
			// Control prompts (navigation, withdrawal, etc.) have no streaming
			// mode. Do not allow a plain instruction to bypass an accepted proof.
			return negotiated && (command.type === "steer" || command.type === "follow_up" ||
				(command.type === "prompt" && command.streamingBehavior !== undefined));
		});
		return {
			branch() {
				if (!binding || closed) return;
				active = currentId = undefined;
				expiredAskReports.clear();
				parked = false;
				deliveries = new WeakMap();
				const challenge = randomUUID();
				const receipt = protect(binding.key, "receipt", { kind: "branch", challenge });
				binding.key = reportBindingKey(binding.key, { ...binding.hello, challenge });
				try { ctx.ui.notify(REPORT_NOTICE + receipt, "info"); }
				catch { /* A lost notice cannot restore the old branch key. */ }
			},
			steered(message: object) {
				const delivery = deliveries.get(message);
				deliveries.delete(message);
				if (delivery?.kind !== "answer" || !valid() || delivery.assignment !== active) return;
				holds.answers?.answered(delivery.questionId);
			},
			// Only the accepted claim captures this task. Its exact continuation
			// object, not the system notice text, can resume the parked grant.
			reserve() {
				const assignment = active;
				if (!assignment || !valid()) return;
				return (message: object) => {
					if (valid() && parked && assignment === active) {
						deliveries.set(message, { kind: "compaction", assignment });
					}
				};
			},
			withdrawn(message: object) {
				const delivery = deliveries.get(message);
				deliveries.delete(message);
				if (delivery?.kind === "task" && current()) {
					notify({ kind: "withdrawn", id: delivery.id, reportId: delivery.assignment.identity.reportId });
				}
			},
			dispose() {
				closed = true;
				active = binding = currentId = undefined;
				detach();
			},
		};
	}
	return { bind };
}

export type WorkerReportReceiver = ReturnType<typeof workerReportReceiver>;
