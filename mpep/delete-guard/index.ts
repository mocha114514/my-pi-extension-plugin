import { realpathSync } from "node:fs";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { DELETE_GUARD_CHILD_ENV, type DeleteApprovalRequest } from "../shared/delete-approval.ts";
import { reportAttention } from "../shared/human-attention.ts";
import { t } from "../shared/i18n/index.ts";
import { ApprovalQueue, askHuman, askSupervisor } from "./approval.ts";
import { provideManagedGuard } from "./managed-proof.ts";
import { detectDeletion } from "./detection.ts";
import { HumanApprovalLifetime } from "./human-lifetime.ts";
import { describeRequest, visible } from "./review.ts";

interface RunnerGuard {
	owner: symbol;
	dispatches: WeakMap<ExtensionContext, { event: object; toolName: string; input: string }>;
	sessionId: string;
	lifetime: AbortController;
	queue: ApprovalQueue;
	human?: HumanApprovalLifetime;
	preferencesErrorReported?: boolean;
	warnAboutOrder: (ctx: ExtensionContext) => void;
}

// Pi 1.11 creates a new ModelRegistry wrapper per AgentSession._buildRuntime,
// even on reload with the same session manager. All contexts from that runner
// share the wrapper, unlike the separate APIs passed to extension factories.
type RunnerGuards = WeakMap<ExtensionContext["modelRegistry"], RunnerGuard | null>;
const SLOT = Symbol.for("mpep.delete-guard.runners.v1");
const shared = globalThis as typeof globalThis & { [SLOT]?: RunnerGuards };
const installations: RunnerGuards = shared[SLOT] ??= new WeakMap();

/** Shared across extensions in the same process to recover original MCP tool labels after 64-char truncation. */
const MCP_LABELS_SLOT = Symbol.for("mpep.mcpToolLabels.v1");
const blocked = (reason: string) => ({ block: true as const, reason });
const doNotBypass = "Do not automatically retry, disguise the command, or delegate it to a subagent to bypass approval.";

function detectToolDeletion(pi: ExtensionAPI, toolName: string, input: unknown, cwd: string) {
	const labels = (globalThis as unknown as Record<symbol, Map<string, string> | undefined>)[MCP_LABELS_SLOT];
	const recordedLabel = labels?.get(toolName);
	const info = pi.getAllTools().find((candidate) => candidate.name === toolName);
	return {
		intent: detectDeletion(toolName, input, cwd, recordedLabel ? [recordedLabel] : [], info),
		info,
	};
}

function managedEntry(): string | undefined {
	const entry = process.env[DELETE_GUARD_CHILD_ENV];
	const finalExtension = process.argv.lastIndexOf("--extension");
	// An inherited marker alone must not suppress a normal Pi's manual guard.
	if (!entry || finalExtension < 0) return;
	const actual = process.argv[finalExtension + 1];
	if (entry !== "1") return actual === entry ? entry : undefined;
	if (process.env.MPEP_CHRISTINA_WORKER !== "1" || !actual) return;
	const worker = fileURLToPath(new URL("../christina-mode/worker/managed-guard.ts", import.meta.url));
	return actual === worker ? actual : undefined;
}

interface RunnerExtension {
	path: string;
	handlers: ReadonlyMap<string, readonly unknown[]>;
}

function getRunnerExtensions(ctx: ExtensionContext): readonly RunnerExtension[] | undefined {
	// Pi 1.9 doesn't expose the runner through ExtensionContext. Its synchronous
	// isIdle callback reads the owning AgentSession getter, which lets us locate
	// this session's runner without leaving a patch installed across an event.
	const proto = AgentSession.prototype;
	const property = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const get = property?.get;
	if (!property?.configurable || !get) return;
	const manager = ctx.sessionManager;
	let extensions: readonly RunnerExtension[] | undefined;
	Object.defineProperty(proto, "isIdle", {
		...property,
		get(this: AgentSession) {
			if (this.sessionManager === manager) {
				const runner = this.extensionRunner as unknown as { extensions?: readonly RunnerExtension[] };
				if (Array.isArray(runner.extensions)) extensions = runner.extensions;
			}
			return get.call(this);
		},
	});
	try { ctx.isIdle(); }
	finally { Object.defineProperty(proto, "isIdle", property); }
	return extensions;
}

function pathKey(path: string): string {
	const normalized = normalize(path);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function makeOrderWarning(entry: string): (ctx: ExtensionContext) => void {
	let canonicalEntry = entry;
	try { canonicalEntry = realpathSync(entry); } catch { /* Keep the loader's original path. */ }
	const guardKey = pathKey(canonicalEntry);
	let extensions: readonly RunnerExtension[] | undefined;
	let lastWarning: string | undefined;

	return (ctx) => {
		try {
			// Use the live handler maps, not configured paths or declared extensions.
			// on()/unsubscribe() may change these maps without replacing the runner.
			extensions ??= getRunnerExtensions(ctx);
			if (!extensions) return;
			const guardIndex = extensions.findIndex(ext => pathKey(ext.path) === guardKey && ext.handlers.get("tool_call")?.length);
			if (guardIndex < 0) return;
			const later = extensions.slice(guardIndex + 1)
				.filter(ext => ext.handlers.get("tool_call")?.length)
				.map(ext => ext.path);
			if (!later.length) {
				lastWarning = undefined;
				return;
			}
			const signature = JSON.stringify(later);
			if (signature === lastWarning) return;
			const message = t("deleteGuard.hookOrderWarning", { extensions: later.map(visible).join(", ") });
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(message);
			lastWarning = signature;
		} catch {
			// Unknown runner shape or unavailable UI must not alter approval behavior.
		}
	};
}

export default function deleteGuard(pi: ExtensionAPI): void {
	// A native package may reintroduce this file after preflight. Only the
	// distinct, final CLI entry may register the guard in a managed subagent.
	if (managedEntry()) return;
	registerDeleteGuard(pi, process.env[DELETE_GUARD_CHILD_ENV] === "1", fileURLToPath(import.meta.url));
}

export function installManagedDeleteGuard(pi: ExtensionAPI, entryUrl: string): void {
	const entry = fileURLToPath(entryUrl);
	if (managedEntry() !== entry) return;
	registerDeleteGuard(pi, true, entry, true);
}

function reportPreferencesError(guard: RunnerGuard, ctx: ExtensionContext): void {
	// Duplicate factories and repeated starts share this runner, not a process-wide flag.
	if (guard.preferencesErrorReported) return;
	guard.preferencesErrorReported = true;
	try {
		const message = t("deleteGuard.preferencesError");
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.warn(message);
	} catch {
		// An unavailable notification channel must not interfere with approval.
	}
}

function registerDeleteGuard(pi: ExtensionAPI, child: boolean, entry: string, managed = false): void {
	let preferencesFailed = false;
	try {
		if (!isPluginEnabled("delete-guard")) return;
	} catch (error) {
		// Only ordinary Pi can fall back to per-call human approval. Child startup
		// and managed registration must propagate the original configuration error.
		if (child || managed) throw error;
		preferencesFailed = true;
	}
	const owner = Symbol();

	const bind = (ctx: ExtensionContext, starting = false): RunnerGuard | null | undefined => {
		const key = ctx.modelRegistry;
		const current = installations.get(key);
		// session_start runs in extension order: the last copy owns the hook.
		// SDK calls before bindExtensions can also claim an unbound runner, but
		// a later tool_call must never steal ownership from another copy.
		if (current === null) return null;
		if (current && !starting && current.owner !== owner) return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (current && current.sessionId === sessionId) {
			if (current.owner !== owner) {
				current.owner = owner;
				current.warnAboutOrder = makeOrderWarning(entry);
			}
			if (preferencesFailed) reportPreferencesError(current, ctx);
			return current;
		}
		const guard: RunnerGuard = {
			owner,
			dispatches: new WeakMap(),
			sessionId,
			lifetime: new AbortController(),
			queue: new ApprovalQueue(),
			human: child ? undefined : new HumanApprovalLifetime(),
			warnAboutOrder: makeOrderWarning(entry),
		};
		installations.set(key, guard);
		current?.lifetime.abort();
		if (preferencesFailed) reportPreferencesError(guard, ctx);
		return guard;
	};

	// Receipt for this exact dispatch object, never a remembered decision
	// or permission for another invocation with the same provider call ID.
	const observed = new WeakSet<object>();
	const attach = () => pi.on("tool_call", async (event, ctx) => {
		try {
			const guard = bind(ctx);
			// Only a duplicate can defer to another handler. A retired runner
			// has no approver, but still allows ordinary non-deletion calls.
			if (guard === undefined) return managed ? blocked("Managed deletion guard lost ownership.") : undefined;
			if (!managed) guard?.warnAboutOrder(ctx);
			// A non-deleting tool can own nested deletion requests. Record its
			// validated input before the detector skips it, never the cloned prompt.
			const branch = child ? undefined : guard?.human?.claim(event, ctx.signal);
			const { intent, info } = detectToolDeletion(pi, event.toolName, event.input, ctx.cwd);
			if (!intent) {
				if (managed && guard) observed.add(event);
				return;
			}
			if (guard === null) return blocked("Deletion blocked: this runner has shut down. Nothing was executed.");
			const { lifetime, queue } = guard;
			const { parentToolCallId } = event;
			const request: DeleteApprovalRequest = {
				...intent,
				toolCallId: event.toolCallId,
				...(typeof parentToolCallId === "string" && parentToolCallId.length > 0 ? { parentToolCallId } : {}),
				arguments: structuredClone(event.input),
			};
			const originalInput = JSON.stringify(event.input);
			// Pi shares one fresh context across a dispatch. If the snapshot
			// repeats the very same handler, only skip an unchanged request.
			const previous = guard.dispatches.get(ctx);
			if (previous?.event === event && previous.toolName === event.toolName && previous.input === originalInput) return;
			guard.dispatches.set(ctx, { event, toolName: event.toolName, input: originalInput });
			const task = ctx.signal ? AbortSignal.any([ctx.signal, lifetime.signal]) : lifetime.signal;
			const signal = branch ? AbortSignal.any([task, branch]) : task;
			if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");

			if (child) {
				// The upstream host owns this one pending call, without an approval
				// deadline. Its answer is never cached for a future invocation.
				if (!ctx.hasUI || ctx.mode !== "rpc") return blocked("Deletion approval channel is unavailable. Nothing was executed.");
				const decision = await askSupervisor(ctx.ui, request, signal);
				if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (decision.decision !== "approve") {
					const detail = decision.reason.trim();
					const reasonSuffix = detail ? `: ${detail}${/[.!?。！？]$/.test(detail) ? "" : "."}` : ".";
					return blocked(`Deletion was not approved${reasonSuffix} Nothing was executed. ${doNotBypass}`);
				}
				if (JSON.stringify(event.input) !== originalInput) return blocked("Tool arguments changed during approval. The changed command was not approved.");
				if (managed) observed.add(event);
				return;
			}

			// Serialize only dialogs that are currently pending. Once a call
			// settles, no permission, denial, timeout record or pause is retained.
			return await queue.run(async () => {
				if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (!ctx.hasUI) return blocked("Deletion blocked: no interactive approval UI is available. Nothing was executed.");
				const ui = ctx.ui;
				const decision = await askHuman(ui, {
					title: t("deleteGuard.title"),
					...describeRequest(request, info),
					labels: {
						deny: t("deleteGuard.deny"),
						approve: t("deleteGuard.approve"),
					},
				}, signal, ctx.mode, () => {
					// A late mount from a retired UI must not alert the replacement.
					if (ctx.ui === ui && ctx.sessionManager.getSessionId() === guard.sessionId) {
						reportAttention(ctx, "approval", {});
					}
				});
				if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (decision === "timeout") {
					return blocked("Deletion blocked: the user did not respond within 60 seconds and may be away from the window. " +
						"Nothing was executed. This request has ended; any later invocation requires a fresh approval.");
				}
				if (decision === "approved") {
					if (JSON.stringify(event.input) !== originalInput) return blocked("Tool arguments changed during approval. The changed command was not approved.");
					return;
				}
				return blocked(`Deletion ${decision === "denied" ? "rejected by the user" : "cancelled without approval"}. Nothing was executed. ${doNotBypass}`);
			}, { signal, value: blocked("Deletion approval was cancelled. Nothing was executed.") });
		} catch (error) {
			// Pi 1.9 propagates tool_call exceptions and blocks execution. Return an
			// explicit block to give detection/UI failures a consistent approval reason.
			return blocked(`Deletion approval could not be completed; the operation was NOT executed. ${String(error)} ${doNotBypass}`);
		}
	});

	if (managed) {
		provideManagedGuard(pi, {
			attach,
			consume: event => observed.delete(event),
			owns(registry) {
				const guard = installations.get(registry);
				return guard?.owner === owner && !guard.lifetime.signal.aborted;
			},
		});
	} else attach();

	if (!child) {
		// Late results must never rebind a retired runner or replace another
		// session's owner. Only session/turn start and dispatch may bind.
		const current = (ctx: ExtensionContext) => {
			const guard = installations.get(ctx.modelRegistry);
			if (guard?.owner === owner && guard.sessionId === ctx.sessionManager.getSessionId()) return guard.human;
		};
		pi.on("turn_start", (event, ctx) => { bind(ctx)?.human?.begin(event.turnIndex, ctx.signal); });
		pi.on("tool_execution_start", (event, ctx) => { current(ctx)?.start(event, ctx.signal); });
		pi.on("tool_execution_end", (event, ctx) => { current(ctx)?.end(event); });
		pi.on("tool_result", (event, ctx) => { current(ctx)?.finish(event, ctx.signal); });
		pi.on("turn_end", (event, ctx) => { current(ctx)?.retire(ctx.signal, event.turnIndex); });
		pi.on("agent_end", (_event, ctx) => { current(ctx)?.retire(ctx.signal); });
	}

	pi.on("session_start", (_event, ctx) => { bind(ctx, true); });
	// Pi emits this after session_start handlers finish, including on reload.
	pi.on("resources_discover", (_event, ctx) => {
		if (!managed) bind(ctx)?.warnAboutOrder(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		const key = ctx.modelRegistry;
		const current = installations.get(key);
		if (current && current.owner !== owner) return;
		// A late hook must not lazily rebind a retired runner. The weak key
		// lets this marker disappear with the runner, not its session file.
		installations.set(key, null);
		current?.lifetime.abort();
	});
}
