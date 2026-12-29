/**
 * One resident process per instance, one committed task at a time. Only a
 * direct check can consume an unread result. It can then be followed up
 * immediately, explicitly kept/dropped, or swept when the parent settles.
 */

import { randomUUID } from "node:crypto";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getAskBridge } from "../shared/ask.ts";
import { registerSubagentActivity } from "../shared/subagent-activity.ts";
import { registerSubagentSources } from "../shared/subagent-continuation.ts";
import { notifyRadiusPayg } from "./radius.ts";
import { attachRunner } from "./lifecycle/runner.ts";
import { discoverAgents, seedPresets, type AgentConfig } from "./agents/catalog.ts";
import { registerSubagentResetCommand } from "./agents/reset-command.ts";
import { RpcSessionMismatchError, RpcSubprocess } from "./rpc/client.ts";
import { DELETE_APPROVAL_SUPERVISOR_PROMPT, registerDeleteApprovalTool } from "./delete-approval/broker.ts";
import { DELETE_APPROVAL_RELAY_PROMPT } from "./delete-approval/relay.ts";
import { emptyUsage, InstancePool, type Instance } from "./pool.ts";
import { DiscoveryRetry } from "./storage/discovery-retry.ts";
import { QuestionContext } from "./delivery/answer-wait.ts";
import { installSubagentNotices } from "./delivery/notices.ts";
import { bindDispatchSource, createRunDispatcher } from "./delivery/dispatcher.ts";
import {
	hasProjectedRecoveryReminder,
	markRecoveryReminderProjected,
	onRetiredLeaseRelease,
	recoveryMailbox,
	retryRetiredLeaseReleases,
	type ReleasedRetiredLease,
} from "./lifecycle/retired-pools.ts";
import { ensureSubagentDirs, mainSessionIdentity, mainSessionKey, mainSessionStorageKey } from "./storage/paths.ts";
import { buildSpawn, resolveWorkingDirectory } from "./startup/spawn-policy.ts";
import { commitDispatch } from "./mailbox/dispatch.ts";
import { committedRunRef, staleRun } from "./mailbox/run-ref.ts";
import { checkResult, continueGuidance, listResult, needsRead } from "./tools/inspect.ts";
import { toolContent, withToolErrors } from "./tools/protocol.ts";
import { sendToRun } from "./tools/send.ts";
import { installSubagentWidget, type SubagentWidgetController } from "./ui/widget.ts";
import {
	renderSubagentCall,
	renderSubagentResult,
	renderControlResult,
	snapshotProgress,
} from "./ui/render.ts";

export default function (pi: ExtensionAPI): void {
	if (!isPluginEnabled("subagent")) return;

	registerSubagentResetCommand(pi);
	ensureSubagentDirs();
	seedPresets();

	let ctx: ExtensionContext | undefined;
	let pool: InstancePool | undefined;
	let closed = false;
	let detachRunner: (() => void) | undefined;
	let detachActivity: (() => void) | undefined;
	let stopObservingReleases: (() => void) | undefined;
	let stopObservingMail: (() => void) | undefined;
	const pendingReminders = new Map<string, { instance: Instance; mailbox: string; unreadOnly: boolean }>();
	// Kept until a successful assistant response. Merely constructing a provider
	// request does not acknowledge a transient, non-persisted context message.
	const projectedRequest = new Map<string, string>();
	let widget: SubagentWidgetController | undefined;
	const refreshWidget = () => {
		// A detached UI must never steal a startup reservation or mask its outcome.
		try { widget?.refresh(); } catch { /* The next pool/UI change can redraw. */ }
	};

	const needsReap = new WeakSet<RpcSubprocess>();
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const starts = new Map<Instance, { cancel: AbortController; done: Promise<void>; cleanupFailure?: Error }>();
	const cancelStarts = () => {
		for (const { cancel } of starts.values()) cancel.abort(new Error("Subagent startup was cancelled."));
	};
	const generations = new WeakMap<Instance, number>();
	const bumpGeneration = (instance: Instance) => {
		const next = (generations.get(instance) ?? 0) + 1;
		generations.set(instance, next);
		instance.delivery?.cancel.abort();
		return next;
	};

	function sessionKey(context: ExtensionContext): string {
		const manager = context.sessionManager;
		return mainSessionKey(manager.getSessionFile(), context.cwd, manager.getSessionId());
	}

	function ensurePool(context: ExtensionContext, instanceRef?: string): InstancePool {
		// Validate before lookup, but keep the original spelling for legacy IDs.
		if (instanceRef !== undefined && !instanceRef.trim()) throw new Error("Invalid subagent instance reference: provide a non-blank ID or suffix.");
		if (closed) throw new Error("Main session has shut down.");
		detachRunner ??= attachRunner(retireSession, context);
		const identity = mainSessionIdentity(context.sessionManager.getSessionFile(), context.cwd, context.sessionManager.getSessionId());
		const key = mainSessionStorageKey(identity);
		if (!pool || pool.sessionKey !== key) {
			detachActivity?.();
			stopObservingReleases?.();
			stopObservingMail?.();
			cancelStarts();
			pool?.retire();
			clearSessionNotices();
			deleteApprovals.closeAll("Main session was replaced.");
			const next = pool = new InstancePool(key, stageRecoveryReminder, DiscoveryRetry.forSession(key), identity);
			detachActivity = registerSubagentActivity(context, () => next.hasActiveWork());
			stopObservingMail = next.onChange(mailChanged);
			const observe = (release: ReleasedRetiredLease) => {
				if (closed || pool !== next || !ctx || sessionKey(ctx) !== key) return "unrelated";
				const recovered = next.recoverReleasedInstance(release);
				if (recovered.state !== "owned") return recovered.state;
				if (closed || pool !== next) return "retry";
				stageRecoveryReminder(recovered.instance);
				return "done";
			};
			stopObservingReleases = onRetiredLeaseRelease(key, observe);
		}
		ctx = context;
		return pool;
	}

	const deleteApprovals = registerDeleteApprovalTool(
		pi,
		(content, guard) => queueNotice(content, guard),
		ensurePool,
		// Resolve the current UI at request time, not the turn that dispatched
		// the child. A same-session rebind need not cancel an existing dialog.
		() => closed ? undefined : ctx,
	);

	// Always use this runtime's own Ask provider, including inside a Christina worker.
	// Deletion approval has a distinct foreground relay and is never an Ask route.
	const askBridge = () => !closed && ctx && pi.events ? getAskBridge(pi, ctx) : undefined;
	const questions = new QuestionContext(pi, () => closed ? undefined : pool);
	// Classify at the actual producer, not by text or a shared delivery key.
	// A terminal mailbox selects the protected path; it grants no authority.
	const dispatcher = (instance: Instance) => createRunDispatcher({
		askBridge, questions,
		activePool: () => closed ? undefined : pool,
		deleteApprovals, generations, needsReap, pendingPrompts,
		queueNotice: (content, guard) => queueNotice(content, guard,
			instance.meta.status !== "running" && instance.meta.unread === true),
	});

	const INSTANCE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
	const NEW_INSTANCE_CLEANUP_WAIT_MS = 10_000;

	/**
	 * Compose the instance id as "<agent>-<name>". The name is chosen by the
	 * main agent for readability; invalid characters are REJECTED rather than
	 * sanitized, so the id the caller remembers always matches reality.
	 */
	function composeInstanceId(agentName: string, name: string | undefined): string {
		const trimmed = name?.trim();
		if (!trimmed) return `${agentName}-${randomUUID().slice(0, 8)}`;
		if (!INSTANCE_NAME_PATTERN.test(trimmed)) {
			throw new Error(`Invalid subagent name "${trimmed}": use 1-64 characters of letters, digits, underscore or hyphen.`);
		}
		return `${agentName}-${trimmed}`;
	}

	/**
	 * Resolve an instance reference. Exact id first; otherwise a unique
	 * "<agent>-<ref>" suffix match. Models sometimes remember only the name
	 * they chose, not the composed id — be forgiving on lookup (never on
	 * creation, where ambiguity would bite later).
	 */
	function resolveInstance(pool: InstancePool, ref: string): Instance | undefined {
		const exact = pool.get(ref);
		if (exact) return pool.recheckForeign(exact);
		const discovered = pool.retryExactDiscovery(ref);
		if (discovered) return discovered;
		return pool.resolveSuffixDiscovery(ref);
	}

	// Conditional and missing references are checked here rather than by schema
	// validation so callers always get actionable re-query instructions.
	const runRefParameter = (description: string) => Type.Optional(Type.String({
		description: `${description} Copy the current runRef from subagent_list or a preview after verifying the task.`,
	}));
	function requireRun(current: InstancePool, instance: Instance, runRef?: string) {
		if (instance.foreignOwner) {
			throw new Error(`${current.foreignMessage(instance.meta.id, instance.foreignOwner)} ` +
				"Omit runRef to preview. Query subagent_list again after ownership changes.");
		}
		return current.runs.require(instance, runRef);
	}
	function selectRun(current: InstancePool, ref: string, runRef?: string) {
		const instance = resolveInstance(current, ref);
		if (!instance) throw staleRun();
		return { instance, verifyRun: requireRun(current, instance, runRef) };
	}

	// Only the three built-in descriptions are advertised. Dispatch re-reads
	// the role settings for each task, including a warm continuation.
	const agentsSummary = discoverAgents().map(a => `${a.name}: ${a.description}`).join("; ");

	const subagent = defineTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a task to a specialized subagent running as an isolated resident Pi process. " +
			"Start a new one with { agent, task } and an optional absolute cwd (defaults to the main agent's directory); " +
			"continue an existing one with { instance, runRef, task } in its original directory (omit cwd). " +
			`Built-in roles: ${agentsSummary}. ` +
			"Every dispatch is ASYNCHRONOUS: the call returns immediately, a light notification arrives when the " +
			"subagent completes, and you fetch the full result with subagent_check. " +
			"Use the returned runRef for a direct read, mid-task supplement, continuation, abort or decision. A new dispatch replaces it.",
		promptSnippet: "delegate an isolated task to a specialized subagent process",
		promptGuidelines: [
			"One task per instance; never queue tasks. Use subagent_send only to supplement the same open task.",
			"Read a finished result directly with subagent_check and its runRef. Continue with subagent({ instance, runRef, task }) without keeping first.",
			"Use subagent_decide to keep an instance for later or drop it now. Read results awaiting decision are swept when your whole run settles unless continued or kept.",
			"Dispatches are asynchronous: do not idle-wait after dispatching; the completion notification will arrive.",
			"When a subagent is interrupted or ends without output (usually a provider failure), do NOT drop it immediately: resume it with a short wrap-up inquiry first — its accumulated work is usually still in context and harvestable.",
			"Name new instances meaningfully (snake_case via the name parameter), e.g. name: frontend_auth_investigation.",
		],
		parameters: Type.Object({
			agent: Type.Optional(Type.Union([
				Type.Literal("scout"), Type.Literal("reviewer"), Type.Literal("worker"),
			], { description: "Built-in role. Required for a new instance." })),
			cwd: Type.Optional(Type.String({
				description: "Absolute working directory for a NEW instance; defaults to the main agent's directory. Omit when continuing an existing instance.",
			})),
			task: Type.String({ description: "The task or follow-up instruction for the subagent." }),
			instance: Type.Optional(Type.String({ description: "Existing instance id to continue; omit to start fresh." })),
			runRef: runRefParameter("Required to continue an existing instance; omit for a new instance."),
			name: Type.Optional(Type.String({
				description:
					"Custom name for a NEW instance (ignored on continuation). The full id becomes \"<agent>-<name>\". " +
					"Use a meaningful snake_case name such as frontend_auth_investigation. " +
					"Allowed: letters, digits, underscore, hyphen; max 64 chars; unique among living instances. " +
					"Omit for a random suffix.",
			})),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, context) {
			return withToolErrors("subagent", async () => {
				const currentPool = ensurePool(context, params.instance);
				const source = captureSource(this, context);
				const task = params.task;
				let instance: Instance;
				let agent: AgentConfig | undefined;
				let verifyRun: (() => void) | undefined;
				if (signal?.aborted) throw new Error("Subagent dispatch was cancelled.");
				if (params.instance !== undefined) {
					if (params.cwd !== undefined) throw new Error("Omit cwd when continuing an existing instance.");
					({ instance, verifyRun } = selectRun(currentPool, params.instance, params.runRef));
					currentPool.assertOwned(instance);
					currentPool.assertAbortSettled(instance);
					if (instance.starting || instance.meta.status === "running") {
						throw new Error(`Subagent instance "${instance.meta.id}" is still running its previous task.`);
					}
					if (needsRead(instance)) {
						throw new Error("Unread result. Call subagent_check directly with the current instance and runRef before continuing.");
					}
					agent = discoverAgents().find(a => a.name === instance.meta.agent);
					if (!agent) throw new Error(`Built-in role "${instance.meta.agent}" is unavailable; cannot continue this instance.`);
				} else {
					const agents = discoverAgents();
					agent = agents.find(a => a.name === params.agent);
					if (!agent) throw new Error(`Unknown agent "${params.agent ?? ""}". Available: ${agents.map(a => a.name).join(", ") || "(none)"}.`);
					const cwd = resolveWorkingDirectory(params.cwd ?? context.cwd);
					const id = composeInstanceId(agent.name, params.name);
					// Share one deadline across successive local cleanups for this key,
					// then elect synchronously without borrowing any cleanup lease.
					const deadline = performance.now() + NEW_INSTANCE_CLEANUP_WAIT_MS;
					for (let pending; (pending = currentPool.pendingLeaseCleanup(id, deadline, signal)); ) {
						const finishWait = currentPool.trackLeaseWait();
						try { await pending; }
						finally { finishWait(); }
						if (signal?.aborted) throw new Error("Subagent dispatch was cancelled.");
						if (closed || pool !== currentPool) {
							throw new Error("Main session was replaced during subagent lease cleanup. Retry the dispatch.");
						}
					}
					if (params.runRef !== undefined) throw staleRun();
					const now = Date.now();
					instance = {
						meta: {
							id, agent: agent.name, cwd, sessionId: randomUUID(), task,
							createdAt: now, updatedAt: now, status: "recovered",
						},
						dir: currentPool.directoryFor(id), displayItems: [], usage: emptyUsage(), finalOutput: "",
					};
					currentPool.add(instance);
				}

				// Reserve before any await. Metadata still describes the last committed run, both
				// in memory and on disk, until startup and mailbox retirement have succeeded.
				let finishStartup!: () => void;
				const startup = {
					cancel: new AbortController(),
					done: new Promise<void>(resolve => { finishStartup = resolve; }),
					cleanupFailure: undefined as Error | undefined,
				};
				verifyRun?.();
				const detachStartup = currentPool.trackStartup(instance, startup.done);
				const generation = bumpGeneration(instance);
				starts.set(instance, startup);
				const startupSignal = signal ? AbortSignal.any([signal, startup.cancel.signal]) : startup.cancel.signal;
				let client = instance.client;
				const sameStartup = () => generations.get(instance) === generation && client === instance.client;
				const verify = () => {
					if (!sameStartup()) throw new Error(`Subagent "${instance.meta.id}" startup was superseded.`);
					currentPool.assertOwned(instance);
					startupSignal.throwIfAborted();
					verifyRun?.();
				};
				instance.starting = true;
				refreshWidget();
				instance.abortInitiated = false;
				let spawned = false;
				let warmMismatch = false;
				try {
					const next = {
						...instance.meta, task, status: "running" as const, unread: false,
						handledLocally: undefined, outputTruncated: undefined, lastError: undefined,
					};
					let assertColdInputs: (() => void) | undefined;
					if (!client?.alive || needsReap.has(client)) {
						if (client) {
							await currentPool.stopStartupClient(client);
							verify();
							currentPool.detachStoppedClient(instance, client);
							client = undefined;
						}
						const cwd = resolveWorkingDirectory(next.cwd ?? context.cwd);
						const needsHistory = params.instance !== undefined && !currentPool.isUnstarted(instance);
						const history = needsHistory ? currentPool.resumeHistory(instance, cwd) : undefined;
						if (needsHistory && !history) throw new Error(`No matching session history for "${next.id}"; drop it and start a new instance.`);
						const plan = await buildSpawn(
							agent, instance, cwd, context, history, verify, startupSignal, !!askBridge(), pi,
						);
						verify();
						assertColdInputs = () => {
							verify();
							if (history) currentPool.assertResumeSource(instance, history, client?.alive ? client : undefined);
							plan.assertCwd();
						};
						const nextClient = new RpcSubprocess(plan.cwd, plan.args, plan.env, assertColdInputs, { id: next.sessionId, file: history });
						nextClient.onRadiusPayg = () => {
							if (!closed && ctx && pool === currentPool && instance.client === nextClient) notifyRadiusPayg(ctx);
						};
						currentPool.attachClient(instance, nextClient, history);
						client = nextClient;
						spawned = true;
						// Seed cold starts (including --session) from the plan. Only a verified
						// reply can override these fields; warm reuse starts from the prior metadata.
						Object.assign(next, {
							cwd: plan.cwd,
							startupDirectory: plan.startupDirectory,
							model: plan.model,
							thinking: plan.thinking,
						});
						await client.start(startupSignal, next);
						if (!client.alive) throw new Error(`Subagent "${next.id}" closed before dispatch.`);
					} else {
						const resident = client;
						const file = await resident.verifySession({ id: next.sessionId }, startupSignal, next, true).catch((error: unknown) => {
							// Only a positive identity mismatch condemns a live writer. A
							// timeout or an unreadable keep receipt can be retried in place.
							if (error instanceof RpcSessionMismatchError) {
								warmMismatch = true;
								needsReap.add(resident);
							}
							throw error;
						});
						verify();
						currentPool.assertWarmResumeSource(instance, file, resident);
					}
					// Readiness can outlive the selected cwd or history. Check before
					// retiring the prior mailbox, while its keep receipt is still current.
					assertColdInputs?.();
					verifyRun?.();
					commitDispatch(currentPool, instance, next);
					// Cold writer callbacks now check the committed dispatch, not its predecessor.
					verifyRun = undefined;
					const runInBackground = dispatcher(instance);
					runInBackground(instance, task, currentPool, agent.stallTimeoutSeconds);
				} catch (error) {
					try {
						if ((spawned || warmMismatch) && client && sameStartup() && currentPool.managesClient(instance)) {
							verifyRun?.();
							needsReap.add(client);
							await currentPool.stopStartupClient(client);
							verifyRun?.();
							if (sameStartup() && currentPool.owns(instance)) currentPool.detachStoppedClient(instance, client);
						}
						if (params.instance === undefined && generations.get(instance) === generation && currentPool.managesClient(instance)) {
							verifyRun?.();
							await currentPool.rollbackUnstarted(instance);
						}
					} catch (cleanup) {
						startup.cleanupFailure = new AggregateError([error, cleanup],
							`Startup of "${instance.meta.id}" failed and cleanup could not be confirmed: ${String(cleanup)}`);
						throw startup.cleanupFailure;
					}
					throw error;
				} finally {
					// An admitted drop supersedes the dispatch generation immediately,
					// even if it fails. Only a replacement startup can take over this flag.
					if (starts.get(instance) === startup) {
						instance.starting = false;
						starts.delete(instance);
					}
					detachStartup();
					finishStartup();
					if (pool === currentPool) refreshWidget();
				}

				const runRef = committedRunRef(currentPool.sessionKey, instance.meta);
				// Only the successful commit reaches here. During startup the old
				// mailbox and temporary selectors cannot prove this new dispatch.
				if (source && pool === currentPool && sameStartup()) {
					bindDispatchSource(source, currentPool, instance, runRef);
				}
				return {
					content: toolContent("subagent", {
						instance: instance.meta.id, runRef, agent: instance.meta.agent, status: "running",
						guidance: "Completion will be announced. Continue other work; use subagent_check to read the result.",
					}),
					details: {
						status: "running",
						instanceId: instance.meta.id,
						runRef,
						agent: instance.meta.agent,
						...snapshotProgress(instance),
						finalOutput: "",
					},
				};
			});
		},

		renderCall: (args, theme) => renderSubagentCall(args as Record<string, unknown>, theme),
		renderResult: (result, { expanded }, theme) => renderSubagentResult(result, { expanded }, theme),
	});
	const captureSource = registerSubagentSources(subagent, route => connectMail(route));
	pi.registerTool(subagent);

	pi.registerTool({
		name: "subagent_send",
		label: "Supplement Subagent Task",
		description:
			"Send one supplement to the same open task, not a new task or follow-up. " +
			"Use ask_reply for questions and the designated approval channel for deletion requests. " +
			"A queued or started receipt does not mean the task is complete. Never resend an unconfirmed supplement.",
		promptSnippet: "supplement the current subagent task without redispatching",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id of the running subagent." }),
			runRef: Type.String({ description: "Current runRef from dispatch, subagent_list or a preview. Verify the task first." }),
			message: Type.String({ description: "Additional information or guidance for this task only." }),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, context) {
			return withToolErrors("subagent_send", () => {
				const currentPool = ensurePool(context, params.instance);
				const selected = selectRun(currentPool, params.instance, params.runRef);
				return sendToRun({
					...selected, pool: currentPool, runRef: params.runRef,
					pendingPrompts, needsReap, approvals: deleteApprovals,
				}, params.message, signal);
			});
		},
		renderResult: renderControlResult,
	});

	pi.registerTool({
		name: "subagent_decide",
		label: "Decide Subagent Fate",
		description:
			"decide what happens to a subagent instance after its result has been read via subagent_check: " +
			"\"keep\" retains the resident process and archives saved history; continuation depends on what is usable. \"drop\" kills it and deletes its files. " +
			"Requires the current runRef. Optional: a direct read already allows immediate continuation. Unread results are not swept.",
		promptSnippet: "keep or drop a delivered subagent instance",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id from the subagent tool result." }),
			runRef: runRefParameter("Required for keep and drop."),
			decision: Type.Union([Type.Literal("keep"), Type.Literal("drop")], { description: "\"keep\" or \"drop\"." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			return withToolErrors("subagent_decide", async () => {
				const currentPool = ensurePool(context, params.instance);
				const { instance, verifyRun } = selectRun(currentPool, params.instance, params.runRef);

				if (params.decision === "drop") {
					const startup = starts.get(instance);
					const dropped = await currentPool.dropExplicitly(instance.meta.id, () => {
						// Only the admitted drop may cancel delivery. The pool owns any
						// failed terminal write while its drop barrier still holds the lease.
						startup?.cancel.abort(new Error("Instance was dropped during startup."));
						bumpGeneration(instance);
						if (instance.client) needsReap.add(instance.client);
						// Join the startup owner before removing its mailbox.
						return startup?.done.then(() => { if (startup.cleanupFailure) throw startup.cleanupFailure; });
					}, verifyRun);
					if (!dropped) throw new Error("Drop interrupted by session replacement. Query subagent_list again.");
					return {
						content: toolContent("subagent_decide", { instance: instance.meta.id, runRef: params.runRef, decision: "drop" }),
						details: { instanceId: instance.meta.id, decision: "drop" },
					};
				}

				const history = currentPool.keep(instance, context.cwd);
				const client = instance.client;
				// Pi cannot report an exact JS string for a raw non-UTF-8 archive,
				// so even a resident writer cannot satisfy the warm resume check.
				const roleAvailable = discoverAgents().some(role => role.name === instance.meta.agent);
				const canContinueHot = roleAvailable && history !== "archive-only-non-utf8" && client?.alive === true && !needsReap.has(client);
				const coldDefinition = history === "resumable" && roleAvailable;
				const continuation = coldDefinition ? "resumable" : canContinueHot ? "hot-only" : "unavailable";
				const historyNote = {
					resumable: coldDefinition ? "" : "History is archived, but the built-in role is unavailable. ",
					none: "No saved session history exists yet. ",
					"archive-only-cwd": "Saved session history was archived, but there is no verified working directory for cold restart. ",
					"archive-only-non-utf8": "Saved session history was archived, but its path contains non-UTF-8 bytes and cannot be reopened by Pi. ",
					"archive-only-header": "Saved session history was archived, but its oversized header could not be verified for cold restart from this filename. ",
				}[history];
				const continueNote = continuation === "unavailable" ? "Continuation is unavailable."
					: "Continue with subagent({ instance, runRef, task })." +
						(continuation === "hot-only" ? " Only available while the original process remains usable." : "");
				return {
					content: toolContent("subagent_decide", {
						instance: instance.meta.id, runRef: params.runRef, decision: "keep", history, continuation,
						guidance: historyNote + continueNote,
					}),
					details: { instanceId: instance.meta.id, decision: "keep", history, continuation },
				};
			});
		},
		renderResult: renderControlResult,
	});

	pi.registerTool({
		name: "subagent_abort",
		label: "Abort Subagent Run",
		description:
			"Interrupt the current task or startup. The process is retained when safe and stopped if retirement is uncertain. " +
			"Continue with subagent({ instance, runRef, task }) or drop via subagent_decide. " +
			"Interrupting the parent with Esc does not abort its subagents.",
		promptSnippet: "interrupt a subagent task or startup",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id of the running subagent to interrupt." }),
			runRef: runRefParameter("Required to interrupt this task or startup."),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			return withToolErrors("subagent_abort", async () => {
				const currentPool = ensurePool(context, params.instance);
				const { instance, verifyRun } = selectRun(currentPool, params.instance, params.runRef);
				currentPool.assertOwned(instance);
				verifyRun();
				if (currentPool.retryAbortedRun(instance)) {
					return {
						content: toolContent("subagent_abort", {
							instance: instance.meta.id, runRef: params.runRef, aborted: true,
							guidance: "Finished saving the abort state. Check subagent_list for the current status.",
						}),
						details: { instanceId: instance.meta.id, aborted: true },
					};
				}
				const client = instance.client;
				const startup = starts.get(instance);
				if (startup) {
					// The startup owner must confirm the RPC tree has stopped.
					// Keep its reservation until both have actually stopped, not just until abort().
					startup.cancel.abort(new Error("Subagent startup was aborted before dispatch."));
					await startup.done;
					if (startup.cleanupFailure) throw startup.cleanupFailure;
					return {
						content: toolContent("subagent_abort", {
							instance: instance.meta.id, runRef: params.runRef, aborted: true,
							guidance: "Startup aborted before dispatch. The previous mailbox is unchanged; query subagent_list for its runRef.",
						}),
						details: { instanceId: instance.meta.id, aborted: true },
					};
				}
				if (instance.meta.status !== "running") {
					throw new Error(`Subagent instance "${instance.meta.id}" is not running (status: ${instance.meta.status}).`);
				}
				const retiring = instance.runPromise;
				currentPool.beginAbort(instance);
				if (client) deleteApprovals.closeClient(client, "Child run was aborted by the main agent.");

				// ONE deadline covers BOTH phases: the RPC abort itself can pend forever
				// (a child stuck in an abort-insensitive tool, or not answering RPC at
				// all — our send() has no timeout), and the run handler's retirement
				// (our own idle polling) may lag behind it. If either phase wedges, the
				// child is declared stuck: force-reap it SYNCHRONOUSLY (killSync — a
				// soft kill's grace window would let a respawn overlap the old process
				// on the same session directory), then degrade to a resumable leftover.
				let retireTimer: ReturnType<typeof setTimeout> | undefined;
				let retired = false;
				try {
					// Pending input can still start the old task after a soft abort.
					// Only a confirmed process stop is sufficient in that window.
					const pendingInput = client && (pendingPrompts.has(client) || client.hasPendingAskReply || client.hasPendingSteer);
					retired = !!client?.alive && !pendingInput && await Promise.race([
						(async () => {
							await client.abort();
							// Abort alone leaves queued user and custom messages behind. Drain
							// them before joining the poller, under the same retirement deadline.
							verifyRun();
							if (!currentPool.abortInFlight(instance) || instance.client !== client) return false;
							await client.clearQueue();
							await retiring?.catch(() => undefined);
							return true;
						})(),
						new Promise<false>((resolve) => {
							retireTimer = setTimeout(() => resolve(false), 15_000);
						}),
					]);
				} catch {
					// A failed abort RPC is not proof of retirement. Use the same confirmed reap as a timeout.
					retired = false;
				} finally {
					// A referenced timer would keep a short-lived print-mode process
					// alive for the full 15s after the race already settled.
					if (retireTimer) clearTimeout(retireTimer);
				}
				// A drop attempt may only have suspended writes and then failed. Wait
				// for its outcome; storage errors are not proof of a committed drop.
				await currentPool.waitForDrop(instance);
				verifyRun();
				let reapError: Error | undefined;
				if (currentPool.abortInFlight(instance) && client && instance.client === client &&
					(!retired || needsReap.has(client) || !client.alive)) {
					retired = false;
					needsReap.add(client);
					// Force directly: stopAndConfirm can send a second soft abort on POSIX.
					reapError = client.killSync();
					if (!reapError) await retiring?.catch(() => undefined);
					await currentPool.waitForDrop(instance);
					verifyRun();
				}
				if (!currentPool.abortInFlight(instance)) {
					throw new Error(`Cannot finalize abort for "${instance.meta.id}": the original instance is no longer writable.`);
				}
				if (reapError && client) {
					try { currentPool.deferAbortStop(instance, client, reapError.message); }
					catch (saveError) {
						throw new AggregateError([reapError, saveError], `Abort state could not be saved after process cleanup failed: ${reapError.message}`);
					}
					throw reapError;
				}
				if (!retired || !client?.alive || instance.client !== client) {
					// A failed drop may already have detached a confirmed-stop client.
					const stoppedClient = instance.client === client ? client : undefined;
					currentPool.saveAbortedRun(instance, "recovered", "Run interrupted; its process was stopped. Any saved history remains available.", stoppedClient);
					return {
						content: toolContent("subagent_abort", {
							instance: instance.meta.id, runRef: params.runRef, aborted: true, killed: true,
							guidance: "Process confirmed stopped. If saved history is available, resume with subagent({ instance, runRef, task }) for a wrap-up.",
						}),
						details: { instanceId: instance.meta.id, aborted: true, killed: true },
					};
				}
				currentPool.saveAbortedRun(instance, "awaiting_decision", "Run aborted by the main agent; no result was produced.");

				return {
					content: toolContent("subagent_abort", {
						instance: instance.meta.id, runRef: params.runRef, aborted: true,
						guidance: `Process retained. ${continueGuidance} Otherwise it will be swept at settlement.`,
					}),
					details: { instanceId: instance.meta.id, aborted: true },
				};
			});
		},
		renderResult: renderControlResult,
	});

	// Pi 1.11 exposes parentToolCallId on tool_call, not on the execute context.
	// The validated input object is passed through to execute. Key by that object
	// so concurrent calls stay independent and blocked calls leave no retained IDs.
	const previews = new WeakSet<object>();
	pi.on("tool_call", event => {
		if (event.toolName === "subagent_check" && event.parentToolCallId !== undefined) previews.add(event.input);
	});

	pi.registerTool({
		name: "subagent_check",
		label: "Check Subagent Result",
		description:
			"Preview a result and its runRef. Only a direct call with the matching runRef marks it read; scripts always preview. This is the ONLY way results are " +
			"delivered: completion notifications are light pings, the full output lives here. " +
			"Works for finished (awaiting decision), interrupted (recovered) and kept instances; for a still-running " +
			"instance it reports progress instead. Includes the latest task's start time and elapsed duration (not lifetime totals). " +
			"After reading, continue directly with subagent or optionally use subagent_decide to keep or drop it.",
		promptSnippet: "preview a result or consume it with a direct check and its current runRef",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id to check (exact id or the unique name suffix)." }),
			runRef: runRefParameter("Omit to preview. Required to mark read outside scripts."),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			return withToolErrors("subagent_check", () => {
				const currentPool = ensurePool(context, params.instance);
				const instance = resolveInstance(currentPool, params.instance);
				if (!instance) {
					if (params.runRef !== undefined) throw staleRun();
					throw new Error(`No subagent instance "${params.instance}" in this session. Use subagent_list to inspect.`);
				}
				const preview = previews.delete(params) || params.runRef === undefined;
				if (params.runRef !== undefined) requireRun(currentPool, instance, params.runRef);
				if (!instance.foreignOwner) {
					if (preview) currentPool.assertPreviewable(instance);
					else currentPool.markRead(instance);
				}
				const runRef = instance.foreignOwner ? undefined : preview ? currentPool.runs.query(instance) : params.runRef;
				return checkResult(currentPool, instance, runRef, preview, deleteApprovals.isRelaying);
			});
		},

		renderCall: (args, theme) => renderSubagentCall(args as Record<string, unknown>, theme),
		renderResult: (result, { expanded }, theme) => renderSubagentResult(result, { expanded }, theme),
	});

	pi.registerTool({
		name: "subagent_list",
		label: "List Subagents",
		description:
			"List the subagent instances of the current session with their current runRef (verify the task before use) and status " +
			"(starting / running / awaiting decision / kept / recovered leftover / deleting), whether the process is alive, " +
			"and an unread flag on results not yet consumed via subagent_check. " +
			"Timing describes the latest task (not the instance lifetime) and is omitted during startup and deletion cleanup. " +
			(deleteApprovals.isRelaying
				? "Child deletion requests are handled by the foreground Christina."
				: "Inspect any pending child deletion requests with subagent_delete_approval({ action: \"list\" })."),
		promptSnippet: "list the subagent instances of the current session",
		parameters: Type.Object({}),

		async execute(_toolCallId, _params, _signal, _onUpdate, context) {
			return withToolErrors("subagent_list", () => listResult(ensurePool(context)));
		},
		renderResult: renderControlResult,
	});

	// ---- Session lifecycle: recovery scan, reminder injection, sweep, cleanup ----

	const {
		queue: queueNotice, clear: resetNoticeQueue, connect: connectMail, changed: mailChanged,
	} = installSubagentNotices(
		pi, () => closed ? undefined : ctx, finishRecoveryProjection,
	);

	function clearSessionNotices(): void {
		questions.clear();
		resetNoticeQueue();
		pendingReminders.clear();
		projectedRequest.clear();
	}

	function stageRecoveryReminder(instance: Instance): void {
		const { meta } = instance;
		const mailbox = recoveryMailbox(meta);
		// A previously checked mailbox is not a new interruption on reload.
		// Also exclude read/kept results written before the read-mailbox stamp.
		if (meta.readMailbox === mailbox || (!meta.unread && meta.status !== "recovered")) return;
		pendingReminders.set(meta.sessionId, { instance, mailbox, unreadOnly: meta.unread === true });
	}

	pi.on("session_start", (_event, context) => {
		closed = false;
		// A UI-only SDK rebind also emits session_start. Only a real pool change
		// (inside ensurePool) or runner retirement should close live approval channels.
		const currentPool = ensurePool(context);
		// Rebind the presence widget even when the pool is unchanged.
		widget?.dispose();
		widget = installSubagentWidget(context, currentPool);
		for (const instance of currentPool.recoverFromDisk()) {
			if (!instance.foreignOwner) stageRecoveryReminder(instance);
		}
	});

	// Additive on purpose. Returning a `systemPrompt` override would freeze the
	// prompt text at this hook and silently mask every section that later hooks
	// add (Pi's built-ins such as codemode load after package extensions), while
	// the transcript would still record them. A named section keeps the rule
	// visible to the model and lets Pi diff it like any other section.
	const SUPERVISOR_SECTION = "subagent-delete-supervision";
	pi.on("before_agent_start", event => {
		event.systemPromptOptions.sections[SUPERVISOR_SECTION] = deleteApprovals.isRelaying
			? DELETE_APPROVAL_RELAY_PROMPT
			: DELETE_APPROVAL_SUPERVISOR_PROMPT;
	});

	// Only the model sees this projection; before_agent_start.message would persist it.
	pi.on("context", (event, context) => {
		const current = pool;
		if (closed || !current || sessionKey(context) !== current.sessionKey) return;
		retryRetiredLeaseReleases(current.sessionKey);
		current.retryDiscoveryForContext();
		projectedRequest.clear();
		const actionable: Instance[] = [];
		for (const [childSessionId, { instance, mailbox, unreadOnly }] of pendingReminders) {
			// A tool can read, drop or replace this mailbox before the next context.
			// Only a transient ownership probe failure should leave it staged.
			const { meta } = instance;
			if (recoveryMailbox(meta) !== mailbox || meta.readMailbox === mailbox || (unreadOnly && !meta.unread)) {
				pendingReminders.delete(childSessionId);
				continue;
			}
			const ownership = current.ownershipState(instance);
			if (ownership === "retry") continue;
			if (ownership !== "owned" || hasProjectedRecoveryReminder(current.sessionKey, childSessionId, mailbox)) {
				pendingReminders.delete(childSessionId);
				continue;
			}
			projectedRequest.set(childSessionId, mailbox);
			actionable.push(instance);
		}
		if (!actionable.length) return;
		const content = [
			`[MPEP subagent] This session has ${actionable.length} leftover subagent instance(s) from an interrupted run:`,
			...actionable.map((i) => `  - ${i.meta.id} (agent: ${i.meta.agent}, status: ${i.meta.status})`),
			"Inspect them with subagent_list (or subagent_check), then either resume/continue or drop them with subagent_decide.",
		].join("\n");
		return { messages: [...event.messages, {
			role: "custom" as const, customType: "mpep-subagent-recovery", display: false,
			timestamp: Date.now(), content,
		}] };
	});

	function finishRecoveryProjection(context: ExtensionContext, accepted: boolean): void {
		if (!pool || closed || !projectedRequest.size || sessionKey(context) !== pool.sessionKey) return;
		if (accepted) {
			for (const [id, mailbox] of projectedRequest) {
				const entry = pendingReminders.get(id);
				if (entry?.mailbox !== mailbox || recoveryMailbox(entry.instance.meta) !== mailbox) continue;
				markRecoveryReminderProjected(pool.sessionKey, id, mailbox);
				pendingReminders.delete(id);
			}
		}
		projectedRequest.clear();
	}

	// Checks and follow-ups can occur in different turns of one parent run.
	// The pool rechecks the read mailbox and skips kept or continued instances.
	pi.on("agent_settled", async () => {
		await pool?.sweepUndecided();
	});

	// Best-effort child reaping when the main process goes away. A force-kill of
	// the parent cannot be intercepted, but crash recovery covers that case.
	// The RPC pipe normally closes with the parent. A surviving writer must still
	// be ruled out by the lease before another host can resume its session.
	const retireSession = () => {
		closed = true;
		const retiring = pool;
		detachActivity?.();
		detachActivity = undefined;
		pool = undefined;
		ctx = undefined;
		try {
			cancelStarts();
			stopObservingReleases?.();
			stopObservingMail?.();
			stopObservingMail = undefined;
			retiring?.retire();
			clearSessionNotices();
			deleteApprovals.closeAll("Main session shut down or reloaded.");
			widget?.dispose();
		} finally {
			widget = undefined;
			stopObservingReleases = undefined;
			detachRunner?.();
			detachRunner = undefined;
		}
	};
	// A normal shutdown can await startup owners. Direct SDK disposal is
	// synchronous: retireSession revokes launch authority and the reaper follows up.
	pi.on("session_shutdown", async () => {
		closed = true;
		cancelStarts();
		try { await Promise.all([...starts.values()].map(startup => startup.done)); }
		finally { retireSession(); }
	});
}
