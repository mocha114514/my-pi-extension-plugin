import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { reportArchive } from "./archive.ts";
import { reportLaunchKey } from "./protocol.ts";
import { workerReportReceiver, type WorkerReportReceiver } from "./receiver.ts";

// Separate Pi entry points can have independent jiti module caches. Exchange
// only a one-shot factory indexed by the actual supervised SDK session. Neither
// the token nor an inbox is an event-bus payload, a command or a model tool.
type Attach = (instance: () => string | undefined) => WorkerReportReceiver | undefined;
const key = Symbol.for("mpep.christina.managed-report.v2");
const carrier = globalThis as typeof globalThis & { [key]?: WeakMap<object, Attach> };
const pending = carrier[key] ??= new WeakMap<object, Attach>();

export function takeManagedReceiver(session: object, instance: () => string | undefined) {
	const attach = pending.get(session);
	pending.delete(session);
	return attach?.(instance);
}

/** Only the final, managed CLI entry calls this. The real guard attaches
 * after the RPC subscription but before session_start and stdin installation.
 * Never reissue this launch to a replacement session or a different runner. */
export function managedReportLaunch(token: string) {
	const launch = reportLaunchKey(token);
	const args = process.argv.slice(2);
	const planned = (name: string) => {
		const index = args.indexOf(name);
		return index >= 0 && index === args.lastIndexOf(name) ? args[index + 1] : undefined;
	};
	const slot = planned("--session-dir");
	const file = planned("--session");
	let attached = false;
	return (session: AgentSession) => {
		if (attached || !slot || !file) return;
		attached = true;
		const manager = session.sessionManager;
		const runner = session.extensionRunner;
		const id = manager.getSessionId();
		pending.set(session, instance => {
			if (manager.getSessionFile() !== file || manager.getSessionDir() !== slot) return;
			const archive = reportArchive(slot, id, file);
			if (!archive) return;
			return workerReportReceiver(process.stdin, launch, {
				slot, archive: archive.proof,
				instanceId: () => session.extensionRunner === runner && session.sessionManager === manager &&
					manager.getSessionId() === id && manager.getSessionFile() === file && archive.current()
					? instance() : undefined,
			});
		});
	};
}
