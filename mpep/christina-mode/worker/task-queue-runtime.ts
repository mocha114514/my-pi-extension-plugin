import { createRequire } from "node:module";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WithdrawnInstruction } from "./abort-queue.ts";
import { inspectPiRuntime } from "./pi-runtime.ts";

type Delivery = "steer" | "followUp";
type QueueMethod = (message: object, ...args: unknown[]) => unknown;
type WorkerAgent = Record<Delivery, QueueMethod> & { followUpMode: string };
type LiveSession = {
	sessionManager: ExtensionContext["sessionManager"];
	agent?: WorkerAgent;
	clearQueue(): unknown;
	readonly pendingMessageCount: number;
};
type Probe = { manager: LiveSession["sessionManager"]; agent?: WorkerAgent; session?: LiveSession };

// Pi exposes only the next delivery via peekQueuedMessages(), not both FIFOs.
// Keep this version-dependent shape local and refuse unsupported runtimes.
interface PendingQueue { messages: unknown[] }
type QueueAgent = WorkerAgent & { steeringQueue?: PendingQueue; followUpQueue?: PendingQueue };

const key = Symbol.for("mpep.christina.worker.task-queue.v1");
const carrier = process as NodeJS.Process & {
	[key]?: {
		probe?: Probe;
		prototypes: WeakSet<object>;
		agents: WeakSet<object>;
		deliveries: WeakMap<object, Delivery>;
		ordering?: { sequence: number; position: WeakMap<object, number> };
	};
};
const shared: NonNullable<typeof carrier[typeof key]> = carrier[key] ??= {
	prototypes: new WeakSet(), agents: new WeakSet(), deliveries: new WeakMap(),
};
// A live agent can retain the original method wrappers across a module reload.
const ordering = shared.ordering ??= { sequence: 0, position: new WeakMap<object, number>() };

/** Only used inside a worker. The same context witness as idle-release identifies
 * the live session, including when a bundled CLI has its own copy of the SDK. */
function observeSession(proto: object | undefined): void {
	if (!proto || shared.prototypes.has(proto)) return;
	const idle = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const getIdle = idle?.get;
	if (!idle?.configurable || !getIdle) return;
	Object.defineProperty(proto, "isIdle", {
		...idle,
		get(this: LiveSession) {
			const probe = shared.probe;
			if (probe && probe.manager === this.sessionManager) {
				probe.agent = this.agent;
				probe.session = this;
			}
			return getIdle.call(this);
		},
	});
	shared.prototypes.add(proto);
}

function configureAgent(agent: WorkerAgent): boolean {
	try {
		if (!shared.agents.has(agent)) {
			const steer = agent.steer;
			const followUp = agent.followUp;
			if (typeof steer !== "function" || typeof followUp !== "function" ||
				(agent.followUpMode !== "all" && agent.followUpMode !== "one-at-a-time")) return false;
			const mark = (kind: Delivery, method: QueueMethod) => function (this: WorkerAgent, message: object, ...args: unknown[]) {
				if (message && typeof message === "object") {
					shared.deliveries.set(message, kind);
					ordering.position.set(message, ++ordering.sequence);
				}
				return method.call(this, message, ...args);
			};
			Object.defineProperties(agent, {
				steer: { value: mark("steer", steer), configurable: true, writable: true },
				followUp: { value: mark("followUp", followUp), configurable: true, writable: true },
			});
			shared.agents.add(agent);
		}
		// The RPC set_follow_up_mode command calls the SettingsManager and writes
		// to shared preferences. Set only the live worker agent's queue instead.
		agent.followUpMode = "one-at-a-time";
		return agent.followUpMode === "one-at-a-time";
	} catch {
		return false;
	}
}

function probeSession(ctx: ExtensionContext): Probe {
	const prior = shared.probe;
	const probe: Probe = { manager: ctx.sessionManager };
	shared.probe = probe;
	try { ctx.isIdle(); }
	catch { return { manager: ctx.sessionManager }; }
	finally { shared.probe = prior; }
	return probe;
}

/** Read the actual user objects, not Pi's text mirrors: equal texts in the two
 * queues can be removed from the wrong mirror at message_start. A message that
 * has already drained into the loop is not evidence of a withdrawal. */
function withdrawQueue(session: LiveSession): WithdrawnInstruction[] | undefined {
	const agent = session.agent as QueueAgent | undefined;
	const steering = agent?.steeringQueue;
	const followUp = agent?.followUpQueue;
	if (!steering || !followUp || !Array.isArray(steering.messages) || !Array.isArray(followUp.messages)) return;
	const removed: Array<WithdrawnInstruction & { position: number }> = [];
	const preserved: Array<{ queue: PendingQueue; before: unknown[]; other: object[] }> = [];
	for (const [queue, mode] of [[steering, "steer"], [followUp, "followUp"]] as const) {
		const other: object[] = [];
		for (const value of queue.messages) {
			if (!value || typeof value !== "object") return;
			const message = value as { role?: string; content?: unknown };
			if (message.role !== "user") {
				other.push(value);
				continue;
			}
			const position = ordering.position.get(value);
			if (position === undefined || shared.deliveries.get(value) !== mode || !Array.isArray(message.content)) return;
			const [part] = message.content;
			if (part?.type !== "text" || typeof part.text !== "string") return;
			removed.push({ mode, text: part.text, position });
		}
		preserved.push({ queue, before: queue.messages, other });
	}
	// A drain can precede message_start (e.g. while preparing a turn). Do not
	// erase its bookkeeping or report it as removed. Retry once stopped instead.
	if (session.pendingMessageCount > removed.length) return;
	if (!removed.length) return [];
	// clearQueue resets both text mirrors and emits Pi's queue_update. Restore
	// only non-user objects in the same synchronous section, without invoking
	// sendMessage/steer or touching Subagent's identity-based notice tickets.
	try { session.clearQueue(); }
	finally {
		// Pi replaces the array on clear. A synchronous queue_update listener
		// may already have appended new items; preserve those behind the old ones.
		for (const { queue, before, other } of preserved) {
			if (other.length && queue.messages !== before) queue.messages = [...other, ...queue.messages];
		}
	}
	if (preserved.some(({ queue, before }) => queue.messages === before)) return;
	return removed
		.sort((a, b) => a.position - b.position)
		.map(({ mode, text }) => ({ mode, text }));
}

export function installWorkerTaskQueue() {
	observeSession(AgentSession?.prototype);
	const { activeCli, root } = inspectPiRuntime();
	if (root && activeCli?.bundle && (activeCli.kind === "node-dist" || activeCli.kind === "bun-dist")) {
		try {
			const host = createRequire(activeCli.file);
			observeSession(host("./index.js").AgentSession?.prototype);
		} catch { /* A foreign prototype cannot witness the live context. */ }
	}
	return {
		configure(ctx: ExtensionContext): boolean {
			const { agent } = probeSession(ctx);
			return !!agent && configureAgent(agent);
		},
		withdraw(ctx: ExtensionContext): WithdrawnInstruction[] | undefined {
			const { session } = probeSession(ctx);
			return session && withdrawQueue(session);
		},
		delivery(message: object): Delivery | undefined {
			return shared.deliveries.get(message);
		},
	};
}
