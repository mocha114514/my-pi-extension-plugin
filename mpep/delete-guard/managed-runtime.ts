import * as fs from "node:fs";
import { AgentSessionRuntime, type AgentSession, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { ManagedProof, registerManagedProof, runnerEntries } from "./managed-proof.ts";

type Notify = (message: string) => void;
type RuntimeHooks = {
	entry: string;
	worker: boolean;
	prefix?: string;
	attach?(session: AgentSession, notify: Notify): void;
	begin?(session: AgentSession, generation: number, notify: Notify): void;
	verify?(session: AgentSession): object;
	restore?(session: AgentSession): void;
	dispose?(session: AgentSession): void;
};

const INSTALLED = Symbol.for("mpep.delete-guard.rpc-root.v1");

function retireChild(cause: unknown): never {
	// Pi catches factory, event and command errors. A normal throw could leave
	// a replacement without a guard serving the parent's previously verified RPC.
	try { fs.writeSync(2, `Managed capability validation failed: ${cause instanceof Error ? cause.message : String(cause)}\n`); }
	finally { process.exit(1); }
}

/** Only the private CLI entry calls this. Pi 1.11 sets the host rebind callback
 * before binding RPC. Capture that one host; all remaining hooks are local to
 * its actual sessions/runners, not other SDK sessions sharing the process. */
export function installManagedRuntime(pi: ExtensionAPI, install: (api: ExtensionAPI) => void, hooks: RuntimeHooks): void {
	const proto = AgentSessionRuntime.prototype;
	if (!Object.hasOwn(proto, INSTALLED)) {
		const setRebind = proto.setRebindSession;
		proto.setRebindSession = function capture(rebind) {
			if (!rebind || !runnerEntries(this.session).some(entry => entry.path === hooks.entry)) {
				return setRebind.call(this, rebind);
			}
			// Only the first managed host needs discovery. Subsequent reloads and
			// replacements use its bound callback, not a process-wide wrapper.
			if (proto.setRebindSession === capture) proto.setRebindSession = setRebind;
			const replace = superviseManagedSession(this.session, hooks);
			return setRebind.call(this, async session => {
				const check = replace(session);
				await rebind(session);
				check();
			});
		};
		Object.defineProperty(proto, INSTALLED, { value: true });
	}
	registerManagedProof(pi, install);
}

/** Pi asks hasHandlers before emitToolCall, including for nested tools. Guard
 * that earlier boundary too, and recheck after every asynchronous approval. */
export function protectDispatch(session: AgentSession, check: () => number): void {
	const local = session as unknown as {
		_beforeToolCall(...args: unknown[]): Promise<unknown>;
	};
	const before = local._beforeToolCall;
	if (typeof before !== "function") throw new Error("Cannot verify Pi's tool call boundary");
	local._beforeToolCall = async (...args) => {
		const generation = check();
		const result = await before.apply(session, args);
		if (check() !== generation) throw new Error("The managed approval generation changed");
		return result;
	};
	const prompt = session.prompt.bind(session);
	const steer = session.steer.bind(session);
	const followUp = session.followUp.bind(session);
	session.prompt = async (...args) => { check(); return prompt(...args); };
	session.steer = async (...args) => { check(); return steer(...args); };
	session.followUp = async (...args) => { check(); return followUp(...args); };
}

/** Pi wraps select but calls through to the original UI. Pin both ends so a
 * replacement on either object cannot inherit an outstanding decision. */
function pinChannel(ui: ExtensionUIContext): () => boolean {
	const { select, notify } = ui;
	if (typeof select !== "function" || typeof notify !== "function") throw new Error("Missing managed approval channel");
	return () => ui.select === select && ui.notify === notify;
}

export function superviseManagedSession(initial: AgentSession, hooks: RuntimeHooks) {
	let current: AgentSession | undefined;
	let generation = 0;
	let loading = false;
	let notify: Notify = () => {};
	const publish = (phase: string, fields?: object) => {
		if (hooks.prefix) notify(hooks.prefix + JSON.stringify({ generation, phase, ...fields }));
	};
	const revoke = () => {
		if (loading) return;
		loading = true;
		generation++;
		publish("loading");
	};

	function attach(session: AgentSession) {
		current = session;
		let proof: ManagedProof;
		let sourceCurrent: () => boolean;
		let channelCurrent: (() => boolean) | undefined;
		const check = () => {
			if (session !== current || loading || !channelCurrent) throw new Error("Managed RPC session is not ready");
			try {
				proof.verify();
				if (!channelCurrent()) throw new Error("The managed approval channel changed");
			} catch (error) {
				revoke();
				throw error;
			}
			return generation;
		};
		const prepare = () => {
			proof = new ManagedProof(session, hooks.entry, hooks.worker);
			const runner = session.extensionRunner;
			const invalidate = runner.invalidate.bind(runner);
			runner.invalidate = (...args) => {
				try { invalidate(...args); }
				finally {
					if (current === session && session.extensionRunner === runner) revoke();
				}
			};
			const emit = runner.emitToolCall.bind(runner);
			runner.emitToolCall = async event => {
				const epoch = check();
				if (session.extensionRunner !== runner) throw new Error("The managed runner was replaced");
				const { input, toolName, toolCallId } = event;
				const active = proof;
				active.consume(event);
				const result = await emit(event);
				// A prior hook can short-circuit with a block. A successful dispatch
				// must have reached the actual owner, not just a matching handler map.
				const reached = active.consume(event);
				if (!result?.block && !reached) {
					if (proof === active) revoke();
					throw new Error("The managed deletion guard did not inspect the call");
				}
				// Pi executes the original argument object. In-place edits by earlier
				// hooks are allowed; substitution must not approve a different object.
				if (epoch !== check() || event.input !== input || event.toolName !== toolName || event.toolCallId !== toolCallId) {
					throw new Error("The managed tool call changed during approval");
				}
				return result;
			};
		};
		const begin = () => {
			revoke();
			hooks.begin?.(session, generation, notify);
		};
		const ready = () => {
			if (session !== current || !loading) throw new Error("Cannot bind a stale managed RPC session");
			const extra = hooks.verify?.(session);
			const guard = proof.verify();
			const runner = session.extensionRunner;
			const ui = runner.getUIContext();
			const wrapperCurrent = pinChannel(ui);
			channelCurrent = () => runner.getUIContext() === ui && wrapperCurrent() && sourceCurrent();
			if (!runner.hasUI() || runner.createContext().mode !== "rpc" || !channelCurrent()) {
				throw new Error("Cannot verify the managed RPC approval channel");
			}
			loading = false;
			publish("ready", { ...extra, guard });
		};

		const bind = session.bindExtensions.bind(session);
		session.bindExtensions = async bindings => {
			if (bindings.mode !== "rpc" || !bindings.uiContext || current !== session) {
				throw new Error("Missing managed RPC bindings");
			}
			const ui = bindings.uiContext;
			try {
				sourceCurrent = pinChannel(ui);
				notify = ui.notify.bind(ui);
				prepare();
				hooks.attach?.(session, message => { if (session === current) notify(message); });
				protectDispatch(session, check);
				begin();
				await bind(bindings);
				ready();
			} catch (error) { retireChild(error); }
		};

		const reload = session.reload.bind(session);
		session.reload = async options => {
			check();
			// Mirror Pi 1.11's two synchronous preconditions before entering any
			// lifecycle hook. Only this no-op path can preserve the current proof;
			// neither error text nor seeing the same runner after a failure suffices.
			if (session.isStreaming) throw new Error("Wait for the current response to finish before reloading.");
			if (session.isCompacting) throw new Error("Wait for compaction to finish before reloading.");

			const previous = session.extensionRunner;
			begin();
			try {
				// Pi 1.11 invokes this after rebuilding the runner and before emitting
				// session_start. Do not pin the previous _buildRuntime on the instance:
				// extensions loaded by this reload may install fresh lifecycle hooks.
				await reload({
					...options,
					beforeSessionStart: async () => {
						if (session !== current || session.extensionRunner === previous) {
							throw new Error("Missing replacement managed RPC runner");
						}
						prepare();
						await options?.beforeSessionStart?.();
					},
				});
				if (session.extensionRunner === previous) throw new Error("Managed reload did not replace the runner");
				ready();
			} catch (error) {
				// Publishing loading permanently retires the previous generation.
				// A partial reload must never replay cached ready evidence.
				retireChild(error);
			}
		};
		const dispose = session.dispose.bind(session);
		session.dispose = () => {
			if (session === current) {
				current = undefined;
				hooks.dispose?.(session);
				revoke();
			}
			dispose();
		};
	}

	attach(initial);
	return (session: AgentSession) => {
		if (current || !loading) retireChild(new Error("Unverified managed RPC session replacement"));
		publish("replaced");
		attach(session);
		return () => {
			if (loading || current !== session) retireChild(new Error("Missing replacement RPC binding"));
		};
	};
}
