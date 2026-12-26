import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Session = Pick<AgentSession, "extensionRunner" | "sessionManager">;

/** A selector, never a mailbox capability. The observer alone knows which
 * original task it associated with the empty token at tool invocation. */
export interface SubagentSource {
	readonly token: object;
	readonly instanceId: string;
	readonly sessionId: string;
	readonly dispatchId: string;
	readonly runRef: string;
}

export type RecordSubagentSource = (
	guard: object, child: Omit<SubagentSource, "token">, current: () => boolean,
) => void;

type Capture = (context: ExtensionContext) => RecordSubagentSource | undefined;

/** Supplied only to the original tool's notice queue on a negotiated
 * worker. Neither a report selector nor a write handle crosses this link. */
export interface CompletionRoute {
	inspect(guard: object): "stale" | "hold" | "steer" | "idle";
	reserve(guards: readonly object[], offered: () => void): (() => void) | undefined;
	run(
		guards: readonly object[], notice: Parameters<AgentSession["sendCustomMessage"]>[0], signal: AbortSignal,
	): Promise<"unavailable" | "withdrawn" | "unconfirmed" | "claimed">;
}

type Connect = (route: CompletionRoute) => { changed(): void; dispose(): void };

interface Reader {
	connect?: Connect;
	read(guard: object): SubagentSource | undefined;
	dispose(): void;
}

type Subscribe = (
	session: Session,
	resolve: (context: ExtensionContext) => Session | undefined,
	remember: (token: object) => boolean,
) => Reader | undefined;

// Pi loads package entries through separate jiti caches. Only subscription
// crosses that boundary. The producer's capture function stays in the tool.
const slot = Symbol.for("mpep.subagent-continuation-source.v1");
const host = globalThis as typeof globalThis & { [slot]?: WeakMap<object, Subscribe> };

/** Register once per actual tool, before Pi wraps its execute method. */
export function registerSubagentSources(definition: { execute: unknown }, connect?: Connect) {
	const execute = definition.execute;
	let active: Capture | undefined;

	const subscribe: Subscribe = (session, resolve, remember) => {
		const runner = session.extensionRunner;
		const manager = session.sessionManager;
		const header = manager.getHeader();
		if (!header || runner.getToolDefinition("subagent") !== definition || definition.execute !== execute) return;
		const id = header.id;
		const file = manager.getSessionFile();
		const sources = new WeakMap<object, () => SubagentSource | undefined>();

		const capture: Capture = context => {
			const current = () => active === capture && session.extensionRunner === runner &&
				runner.getToolDefinition("subagent") === definition && definition.execute === execute &&
				session.sessionManager === manager && context.sessionManager === manager &&
				manager.getHeader() === header && manager.getSessionId() === id &&
				manager.getSessionFile() === file && resolve(context) === session;
			if (!current()) return;
			const token = Object.freeze({});
			if (remember(token) !== true) return;
			return (guard, child, valid) => {
				if (!current() || !valid()) return;
				const source = Object.freeze({ token, ...child });
				sources.set(guard, () => current() && valid() ? source : undefined);
			};
		};
		active = capture;
		return {
			connect,
			// Neither a copied guard nor its public key can retrieve a source.
			read(guard) {
				try { return sources.get(guard)?.(); }
				catch { return; }
			},
			dispose() {
				if (active === capture) active = undefined;
			},
		};
	};
	try {
		const tools = host[slot] ??= new WeakMap<object, Subscribe>();
		if (!tools.has(definition)) tools.set(definition, subscribe);
	} catch { /* An unavailable bridge must not prevent tool registration. */ }

	return (receiver: unknown, context: ExtensionContext): ReturnType<Capture> => {
		try { if (receiver === definition) return active?.(context); }
		catch { /* Observation must not participate in startup or rollback. */ }
	};
}

/** Resolve the actual session behind each invocation. Two runners can share
 * a registry, manager and even the same archive. No report grant is shared. */
export const bindSubagentSources: Subscribe = (session, resolve, remember) => {
	try {
		const definition = session.extensionRunner.getToolDefinition("subagent");
		if (definition) return host[slot]?.get(definition)?.(session, resolve, remember);
	} catch { /* A stale runner cannot subscribe. */ }
};
