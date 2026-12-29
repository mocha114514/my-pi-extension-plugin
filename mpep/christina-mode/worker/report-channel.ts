import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openFrame, protect, reportLaunchKey } from "./reports/protocol.ts";

// A distinct RPC dialog namespace and frame purpose. This channel needs the
// managed launch, never a report handshake, assignment or mailbox capability.
export const SUPPLEMENT_PREFIX = "mpep:christina-supplement:v1:";
export const SUPPLEMENT_ACCEPTED = "accepted";

interface Supplement {
	sessionId: string;
	sequence: number;
	message: string;
}

interface ManagedChannel {
	session: AgentSession;
	seal(sessionId: string, message: string): string;
}

// The managed entry and the worker extension can have separate module caches.
// Only the supervised RPC session may bind a tool, not another SDK session
// that happens to inherit the worker environment in the same process.
const slot = Symbol.for("mpep.christina.supplement.v1");
const carrier = globalThis as typeof globalThis & { [slot]?: WeakMap<object, ManagedChannel> };
const channels = carrier[slot] ??= new WeakMap<object, ManagedChannel>();

export function beginSupplementChannel(session: AgentSession, token: string, generation: number): void {
	const key = reportLaunchKey(token);
	let sequence = 0;
	channels.set(session.sessionManager, {
		session,
		seal(sessionId, message) {
			return protect(key, SUPPLEMENT_PREFIX + generation, { sessionId, sequence: ++sequence, message });
		},
	});
}

export function bindSupplementChannel(ctx: ExtensionContext) {
	if (ctx.mode !== "rpc") return;
	const manager = ctx.sessionManager;
	const channel = channels.get(manager);
	if (!channel) return;
	const { session } = channel;
	const runner = session.extensionRunner;
	const sessionId = manager.getSessionId();
	const ui = ctx.ui;
	if (runner.getUIContext() !== ui) return;

	return {
		current(live: ExtensionContext) {
			return channels.get(manager) === channel && session.extensionRunner === runner &&
				session.sessionManager === manager && manager.getSessionId() === sessionId &&
				live.mode === "rpc" && live.sessionManager === manager && live.ui === ui;
		},
		async send(message: string, signal?: AbortSignal) {
			// In RPC mode select is a correlated request/response, not a human
			// prompt. A missing reply is ambiguous: never replay the message.
			const title = SUPPLEMENT_PREFIX + channel.seal(sessionId, message);
			const reply = await ui.select(title, [SUPPLEMENT_ACCEPTED], { signal, timeout: 5_000 });
			return reply === SUPPLEMENT_ACCEPTED;
		},
	};
}

/** Only a fresh frame from the current managed runner can carry worker text. */
export function openSupplement(token: string, generation: number, title: string): Supplement | undefined {
	try {
		const frame = openFrame(reportLaunchKey(token), SUPPLEMENT_PREFIX + generation, title.slice(SUPPLEMENT_PREFIX.length)) as Supplement;
		if (typeof frame.sessionId !== "string" || !frame.sessionId || !Number.isSafeInteger(frame.sequence) ||
			typeof frame.message !== "string" || !frame.message.trim()) return;
		return frame;
	} catch { /* An invalid supplement is unrelated to grant or guard admission. */ }
}
