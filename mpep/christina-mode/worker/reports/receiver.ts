import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { bindSubagentSources, CompletionRoute } from "../../../shared/subagent-continuation.ts";
import { withReportFile } from "../../storage/report-files.ts";
import { mailboxFile, reportIdentity, reportSlotPin, type ReportIdentity } from "../../storage/report-mailbox.ts";
import type { bindAskHandoff } from "../task-queue/ask-handoff.ts";
import type { Admit } from "./admission.ts";
import type { ReportAssignment, ReportEmissionPort } from "./emission.ts";
import { WorkerContinuations } from "./continuation.ts";
import {
	HANDOFF_COMMAND, HANDOFF_NOTICE, REPORT_HANDOFF, type HandoffReply,
	openFrame, protect, reportBindingKey, reportOrigin, REPORT_NOTICE, REPORT_ORIGIN, REPORT_PROBE, REPORT_PROMPT,
	type ReportHello, type ReportInstruction, type ReportOrigin, type ReportReady, type ReportReceipt,
} from "./protocol.ts";
import { observeRpcInput } from "./rpc-input.ts";

interface WorkerOwner extends Pick<ReportEmissionPort, "slot" | "entry"> {
	/** Independent local witness from the original managed launch and tree binding. */
	instanceId(): string | undefined;
	archive?: string;
}

type SourceReader = NonNullable<ReturnType<typeof bindSubagentSources>> & {
	current(ctx: ExtensionContext): boolean;
	pin(): () => boolean;
	settling?(): boolean;
};

type Activation = {
	admit: Admit;
	run?: CompletionRoute["run"];
	current(): boolean;
	observeSources?(remember: (token: object) => boolean): SourceReader | undefined;
};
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
		let sealing: ReportIdentity | undefined;
		let sources: SourceReader | undefined;
		let origin: { value: ReportOrigin; branch: () => boolean; reportId: string } | undefined;
		let handoff: WorkerContinuations | undefined;
		let queue: ReturnType<NonNullable<SourceReader["connect"]>> | undefined;
		let turn = 0;
		const ordinary = new Set<string>();
		const children = new WeakMap<object, ReportOrigin>();
		let parked = false;
		let binding: { hello: ReportHello; key: Buffer; target: Activation } | undefined;
		let deliveries = new WeakMap<object, Delivery>();
		const valid = () => !closed && !!instanceId && owner.instanceId() === instanceId &&
			manager === ctx.sessionManager && manager.getSessionId() === sessionId;
		const current = () => valid() && !!binding?.target.current() && input.current();
		const matches = (identity: ReportIdentity) => identity.sessionId === sessionId && identity.instanceId === instanceId &&
			identity.workerId === binding?.hello.workerId && identity.storageKey === binding.hello.storageKey &&
			identity.mainSessionId === binding.hello.mainSessionId;
		const boundToWorker = (identity: ReportIdentity) => valid() && matches(identity);

		// Match WorkerActivity: an abort ends a reservation, and an error
		// also ends Ask. Preview and settlement must agree on a normal final.
		function waitsForContinuation(outcome: Parameters<ReportEmissionPort["verdict"]>[2]): boolean {
			return (holds.compaction() && outcome !== "aborted") ||
				(outcome === "completed" && !!holds.answers?.unanswered);
		}

		// The empty token is minted by the actual subagent tool before its
		// first await. Never infer its parent from the task at completion.
		function remember(token: object) {
			if (!origin || !active || parked || !current() || !origin.branch() ||
				active.identity.reportId !== origin.reportId) return false;
			children.set(token, origin.value);
			return true;
		}

		function readOrigin(guard: object) {
			try {
				if (!sources || !origin || !current() || !origin.branch()) return;
				const child = sources.read(guard);
				if (!child || children.get(child.token) !== origin.value) return;
				return Object.freeze({ origin: origin.value, child, active: !!active });
			} catch { return; }
		}

		function completionRoute(run: CompletionRoute["run"]): CompletionRoute {
			return {
				inspect(guard) {
					const source = readOrigin(guard);
					if (!source || !handoff) return "stale";
					if (parked || sealing || ordinary.size || sources?.settling?.() || holds.compaction()) return "hold";
					if (source.active) return ctx.isIdle() ? "hold" : "steer";
					return ctx.isIdle() && !ctx.hasPendingMessages() && !holds.answers?.unanswered ? "idle" : "hold";
				},
				// Before an offer the queue observes a passive candidate, not a
				// running turn. No session reservation, waiter or timer is held.
				// run() reopens this exact ordered set: with an assignment already
				// present WorkerContinuations returns its handle without a new send.
				reserve(guards, offered) {
					const handle = handoff?.request(guards);
					if (!handle) return;
					const detach = handle.onChange(offered);
					return () => { detach(); handle.withdraw(); };
				},
				run,
			};
		}

		function createHandoff() {
			return new WorkerContinuations({
				read: readOrigin,
				previous: () => origin?.reportId,
				ready: taking => current() && !active && !parked && !sealing && !ordinary.size &&
					!holds.compaction() && !holds.answers?.unanswered && !ctx.hasPendingMessages() && (taking || ctx.isIdle()),
				inspect(grant) {
					const identity = reportIdentity(grant.identity);
					if (!matches(identity) || grant.version !== 1 || typeof grant.key !== "string" || !/^[a-f0-9]{64}$/.test(grant.key) ||
						grant.slotPin !== reportSlotPin(owner.slot, identity)) throw new Error("Invalid continuation binding.");
					withReportFile(mailboxFile(owner.slot, identity), grant.filePin, false, (_fd, size) => {
						if (size) throw new Error("Continuation mailbox already used.");
					});
					return { identity, grant };
				},
				accept(assignment) {
					holds.answers?.beginReport();
					active = assignment;
					currentId = assignment.identity.reportId;
					origin!.reportId = currentId;
				},
				send(frame) {
					try {
						if (!binding || !current()) return;
						const sealed = protect(binding.key, "handoff:up", frame);
						ctx.ui.notify(REPORT_NOTICE + HANDOFF_NOTICE + sealed, "info");
					} catch { /* Never infer a negative acknowledgment from a pipe failure. */ }
				},
			});
		}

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
				handoff?.retire();
				active = currentId = sealing = origin = undefined;
				return;
			}
			// A parked Ask can be replaced without another settlement verdict.
			if (delivery.kind === "task") {
				ordinary.delete(delivery.id);
				handoff?.retire(true);
				retireAssignment();
			}
			active = delivery.assignment;
			parked = false;
			currentId = active.identity.reportId;
			if (delivery.kind === "task") {
				holds.answers?.beginReport();
				sealing = undefined;
				const taskId = sources ? randomUUID() : undefined;
				origin = sources && taskId ? {
					value: reportOrigin(active.identity, taskId), branch: sources.pin(), reportId: currentId,
				} : undefined;
				notify({
					kind: "taken", id: delivery.id, reportId: currentId, taskId,
					turn: handoff ? ++turn : undefined,
					drainedThrough: handoff && !ordinary.size ? lastRequest : undefined,
				});
			}
			queue?.changed();
			return active;
		}

		function open(id: string, encoded: unknown) {
			if (negotiated || !input.current() || !valid() || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error();
			const hello = openFrame(launch, "open", encoded) as ReportHello;
			if (hello.sessionId !== sessionId || hello.instanceId !== instanceId || !hello.challenge ||
				hello.archive !== owner.archive || (hello.origin !== undefined && hello.origin !== REPORT_ORIGIN)) throw new Error();
			if (hello.handoff !== undefined && (hello.handoff !== REPORT_HANDOFF || hello.origin !== REPORT_ORIGIN)) throw new Error();
			// Prove the intended slot against local physical storage before
			// offering anything. The foreground never supplies a directory.
			reportSlotPin(owner.slot, reportIdentity({ ...hello, reportId: hello.challenge }));
			const key = reportBindingKey(launch, hello);
			let protectedOutput = false;
			const target = activate({
				slot: owner.slot, take,
				canAutoReport({ identity, grant }) {
					// A final seal is not a live assignment. The emitter normalizes
					// the identity on delivery but retains the exact grant object.
					return active?.grant === grant && identity.reportId === currentId && !parked && !sealing &&
						boundToWorker(identity) && !waitsForContinuation("completed");
				},
				// A detached pipe must not prevent a previously admitted worker
				// from making a durable result. Transport is required on admission.
				current(id) {
					if (!boundToWorker(id)) return false;
					// finish() checks this same object once more immediately before
					// sealing. The retired report ID is not a reusable write cursor.
					if (sealing === id) {
						sealing = undefined;
						return true;
					}
					return id.reportId === currentId;
				},
				verdict(id, boundary, outcome) {
					const waiting = waitsForContinuation(outcome);
					parked = waiting && boundary === "settled";
					if (!parked) {
						if (sources && id.reportId === currentId) {
							currentId = undefined;
							sealing = waiting ? undefined : id;
							// No candidate may mean no final current() call. Never
							// carry that exception beyond synchronous publication.
							if (sealing) queueMicrotask(() => {
								if (sealing === id) sealing = undefined;
							});
						}
						retireAssignment();
					}
					queue?.changed();
					return waiting ? "waiting" : "terminal";
				},
				entry: owner.entry,
				ready() { protectedOutput = true; },
			});
			if (!protectedOutput || !target || !target.current()) throw new Error();
			binding = { hello, key, target };
			negotiated = true;
			const proof: ReportReady = { ready: true, archive: owner.archive };
			if (hello.origin === REPORT_ORIGIN && owner.archive) {
				sources = target.observeSources?.(remember);
				if (sources) proof.origin = REPORT_ORIGIN;
				if (sources && hello.handoff === REPORT_HANDOFF && (!target.run || sources.connect)) {
					handoff = createHandoff();
					if (target.run) queue = sources.connect?.(completionRoute(target.run));
					proof.handoff = REPORT_HANDOFF;
				}
			}
			return protect(key, "ready:" + id, proof);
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
			// A queued instruction fences preparation, not ownership. Release
			// only its own reservation on a proven withdrawal, unused or take.
			if (handoff && grant) ordinary.add(id);
			const unused = () => {
				ordinary.delete(id);
				if (grant) notify({ kind: "unused", id, reportId });
				queue?.changed();
			};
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
			if (command.type === HANDOFF_COMMAND) {
				try {
					if (handoff && binding && current()) {
						handoff.receive(openFrame(binding.key, "handoff:down", command.frame) as HandoffReply);
						queue?.changed();
					}
				} catch { /* Never forward controls or expose their contents to Pi. */ }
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
			/** Retired means no live assignment here. Only a successful claim
			 * at the original foreground can independently prove settlement. */
			readOrigin,
			get supportsHandoff() { return !!handoff && !closed; },
			/** Pin the same private sources across async preparation. Pi is already
			 * busy during _prepareRun, so this is not another idle admission. */
			pinContinuation(guards: readonly object[]) {
				if (!handoff || !origin || !guards.length) return;
				const task = origin;
				const reportId = task.reportId;
				const members = guards.map(guard => ({ guard, child: readOrigin(guard)?.child }));
				const live = () => origin === task && task.reportId === reportId && !active && !parked && !sealing &&
					!ordinary.size && !holds.compaction() && !holds.answers?.unanswered && !ctx.hasPendingMessages() &&
					members.every(({ guard, child }) => !!child && readOrigin(guard)?.child === child);
				if (live()) return live;
			},
			requestContinuation(guards: readonly object[]) {
				try { return handoff?.request(guards); }
				catch { return; }
			},
			retains(next: ExtensionContext) {
				try { return !!sources && current() && sources.current(next); }
				catch { return false; }
			},
			unidentified() { handoff?.retire(); origin = undefined; queue?.changed(); },
			branch() {
				if (!binding || closed) return;
				active = currentId = sealing = origin = undefined;
				handoff?.retire();
				queue?.changed();
				ordinary.clear();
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
					ordinary.delete(delivery.id);
					notify({ kind: "withdrawn", id: delivery.id, reportId: delivery.assignment.identity.reportId });
					queue?.changed();
				}
			},
			dispose() {
				closed = true;
				queue?.dispose();
				queue = undefined;
				handoff?.retire();
				ordinary.clear();
				active = binding = currentId = sealing = origin = undefined;
				detach();
				sources?.dispose();
				sources = undefined;
			},
		};
	}
	return { bind };
}

export type WorkerReportReceiver = ReturnType<typeof workerReportReceiver>;
