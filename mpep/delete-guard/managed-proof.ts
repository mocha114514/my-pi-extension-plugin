import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";

type Runner = AgentSession["extensionRunner"];
type Entry = { path: string; handlers: Map<string, unknown[]> };
type Registration = {
	attach(): void;
	consume(event: object): boolean;
	owns(registry: ExtensionContext["modelRegistry"]): boolean;
};

// Pi wraps each pi.on callback in a fresh function. Obtain that exact wrapper
// from the live entry during our synchronous registration, not by counting
// handlers or invoking arbitrary extension code with a synthetic tool call.
const KEY = Symbol.for("mpep.delete-guard.managed-proof.v1");
const carrier = globalThis as typeof globalThis & { [KEY]?: {
	registrations: WeakMap<ExtensionAPI, Registration>;
	pending: WeakMap<ExtensionContext["modelRegistry"], ManagedProof>;
} };
const proofs = carrier[KEY] ??= { registrations: new WeakMap(), pending: new WeakMap() };

export function provideManagedGuard(pi: ExtensionAPI, registration: Registration): void {
	if (proofs.registrations.has(pi)) throw new Error("Duplicate managed delete guard");
	proofs.registrations.set(pi, registration);
}

export function registerManagedProof(pi: ExtensionAPI, install: (api: ExtensionAPI) => void): void {
	const enabled = isPluginEnabled("delete-guard");
	install(pi);
	const registration = proofs.registrations.get(pi);
	proofs.registrations.delete(pi);
	if (enabled !== Boolean(registration)) throw new Error("Missing or unexpected managed delete guard");
	pi.on("session_start", (_event, ctx) => {
		const proof = proofs.pending.get(ctx.modelRegistry);
		if (!proof) throw new Error("No managed runner awaiting registration");
		proof.bind(registration);
	});
}

export function runnerEntries(session: AgentSession): Entry[] {
	const { extensions } = session.extensionRunner as unknown as { extensions?: Entry[] };
	if (!Array.isArray(extensions)) throw new Error("Cannot inspect Pi's extension registrations");
	return extensions;
}

export function assertRunnerActive(runner: Runner): void {
	(runner as unknown as { assertActive(): void }).assertActive();
}

const invalid = () => new Error("Pi cannot verify the final managed delete-guard entry, owner or handler order");

/** A proof belongs to one concrete runner, not to a session ID or file. */
export class ManagedProof {
	private readonly entry: Entry;
	private readonly runner: Runner;
	private readonly registry: ExtensionContext["modelRegistry"];
	private registration?: Registration;
	private handler?: unknown;
	private dispatch?: Runner["emitToolCall"];
	private bound = false;

	constructor(private readonly session: AgentSession, private readonly path: string, worker: boolean) {
		const entries = runnerEntries(session);
		const matches = entries.filter(entry => entry.path === path);
		if (matches.length !== 1 || !matches[0].handlers.get("session_start")?.length) throw invalid();
		this.entry = matches[0];
		this.runner = session.extensionRunner;
		this.registry = this.runner.getModelRegistry();
		// Only Christina's dedicated, guard-only entry may move past discovery
		// and SDK factories. Never reorder any pair of third-party extensions.
		if (worker && entries.at(-1) !== this.entry) {
			entries.splice(entries.indexOf(this.entry), 1);
			entries.push(this.entry);
		}
		proofs.pending.set(this.registry, this);
	}

	bind(registration?: Registration): void {
		if (this.bound || this.entry.handlers.get("tool_call")?.length) throw invalid();
		proofs.pending.delete(this.registry);
		if (registration) {
			if (!registration.owns(this.registry)) throw invalid();
			registration.attach();
			this.handler = this.entry.handlers.get("tool_call")?.[0];
			if (typeof this.handler !== "function") throw invalid();
		}
		this.dispatch = this.runner.emitToolCall;
		this.registration = registration;
		this.bound = true;
	}

	consume(event: object): boolean {
		return !this.registration || this.registration.consume(event);
	}

	verify(): "registered" | "disabled" {
		assertRunnerActive(this.runner);
		const entries = runnerEntries(this.session);
		const calls = this.entry.handlers.get("tool_call") ?? [];
		if (!this.bound || this.session.extensionRunner !== this.runner || this.runner.getModelRegistry() !== this.registry ||
			this.entry.path !== this.path || !entries.includes(this.entry) || entries.filter(e => e.path === this.path).length !== 1) {
			throw invalid();
		}
		if (!this.registration) {
			if (calls.length) throw invalid();
			return "disabled";
		}
		if (calls.length !== 1 || calls[0] !== this.handler || !this.registration.owns(this.registry) ||
			this.dispatch !== this.runner.emitToolCall || typeof this.dispatch !== "function" ||
			!this.runner.hasHandlers("tool_call") || entries.findLast(e => e.handlers.get("tool_call")?.length) !== this.entry) {
			throw invalid();
		}
		return "registered";
	}
}
