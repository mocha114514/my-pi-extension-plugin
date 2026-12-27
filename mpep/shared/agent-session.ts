import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Pi binds ctx.isIdle() to the owning AgentSession's getter. Observe that one
 * synchronous read, not a session ID (multiple windows can share an ID).
 * Restore the descriptor before returning, even if the runner was invalidated.
 */
export function probeAgentSession(ctx: ExtensionContext, proto: object = AgentSession.prototype): AgentSession | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const read = descriptor?.get;
	if (!descriptor?.configurable || !read) return;

	const manager = ctx.sessionManager;
	let session: AgentSession | undefined;
	Object.defineProperty(proto, "isIdle", {
		...descriptor,
		get(this: AgentSession) {
			if (this.sessionManager === manager) session = this;
			return read.call(this);
		},
	});
	try {
		ctx.isIdle();
	} finally {
		Object.defineProperty(proto, "isIdle", descriptor);
	}
	return session;
}
