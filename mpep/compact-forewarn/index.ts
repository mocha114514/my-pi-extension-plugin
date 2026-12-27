import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import {
	COMPACTION_HANDOFF,
	COMPACTION_REQUEST,
	CompactionCursor,
	compactionIdentity,
	compactionRunner,
	matchesCompaction,
	publishCompaction,
	reserveNativeSupplement,
	type CompactionHandoff,
	type CompactionRequest,
	type CompactionSignal,
} from "../shared/compaction-request.ts";
import { t } from "../shared/i18n/index.ts";
import { SteerReceipts } from "../shared/steer-receipts.ts";
import { buildCompactionCompletedNotice, NativeCompactionContinuation } from "./continuation.ts";
import { ForegroundResume } from "./foreground-resume.ts";
import { COMPLETION_TYPE, PairedNotices, projectSummary } from "./paired-notices.ts";
import { WARNING_HEADER, WARNING_TYPE, WarningCycles } from "./warnings.ts";

/**
 * Compact Forewarn (/m-ask)
 *
 * Fires a forewarning before Pi's own auto-compaction kicks in. When the
 * estimated context usage crosses `contextWindow - reserveTokens - margin`
 * (margin defaults to 30000 tokens, adjustable via /m-ask), the extension
 * records one warning and adds a <system-reminder> to the conversation. Tool
 * runs receive it as steering; a finished text reply adds it to context
 * without starting another turn. The tool itself is NOT gated: the
 * model may call it at any time, ideally at clean milestones or major task
 * boundaries, and the forewarning simply nudges it to do so near the limit.
 * The forewarn flag resets as soon as Pi reports the compaction (manual,
 * threshold, or overflow), so the extension can warn again as usage climbs.
 *
 * The tool does not call `ctx.compact()` itself. That API always aborts an
 * active run first, and the aborted follow-up assistant message is what the
 * TUI paints as the red "Operation aborted" line. Instead the tool returns
 * `terminate: true`, which ends the run normally. Compaction starts later, from
 * `agent_settled`, when the run is already idle and abort is a no-op.
 */

const COMMAND = "m-ask";
const TOOL_NAME = "request_compaction";
const ENTRY_TYPE = "compact-forewarn";
const DEFAULT_MARGIN_TOKENS = 30_000;

// Keep the v1 boolean export for existing read-only observers.
export { PENDING_SLOT } from "../shared/compaction-request.ts";

/**
 * The reminder is always English: it is an instruction for the model, not UI
 * copy, so it stays out of the i18n tables on purpose.
 */
function buildReminder(marginTokens: number, issuedAt: string): string {
	return [
		"<system-reminder>",
		WARNING_HEADER,
		`This notice was issued at ${issuedAt}. It stays in the conversation history. Once any compaction has completed, every copy of this notice with an earlier timestamp is OBSOLETE — never act on it again; only the newest notice matters.`,
		`A context compaction will trigger soon (approximately ${marginTokens.toLocaleString("en-US")} tokens remaining).`,
		"To keep a sudden compaction from splitting an atomic piece of work, please:",
		`1. If you see this notice while at a clean task boundary (an old task has ended, a new one is starting) or a milestone, call \`${TOOL_NAME}\` immediately before proceeding.`,
		"2. Take stock of the current situation and make a brief plan.",
		"3. Finish the locally coherent unit of work you are in the middle of, so nothing atomic gets cut in half.",
		`4. Before calling \`${TOOL_NAME}\`, state your completed progress and upcoming tasks in your response text, and pass upcoming tasks into the \`next_steps\` parameter of \`${TOOL_NAME}\`.`,
		`5. Proactively call \`${TOOL_NAME}\` by itself, with no other tool calls in that response. The turn ends after it returns. Once compaction finishes, you will be automatically resumed to continue your remaining work seamlessly.`,
		`If you are not in the middle of anything that needs continuity, call \`${TOOL_NAME}\` right away.`,
		"</system-reminder>",
	].join("\n");
}

export default function compactForewarn(pi: ExtensionAPI): void {
	if (!isPluginEnabled("compact-forewarn")) return;

	// Session-scoped state machine: disarmed -> armed (forewarn sent) -> disarmed
	// (compaction observed). `pending` means the model asked to compact and the
	// current run must stop. `compactionStarted` means ctx.compact() was issued
	// and has not settled yet, so a later agent_settled cannot start a second one.
	let armed = false;
	let binding: CompactionRequest | undefined;
	const steers = new SteerReceipts<{
		customType: string;
		details: ReturnType<WarningCycles["details"]>;
		content: string;
		display: boolean;
	}>();
	let pending = false;
	let compactionStarted = false;
	let pendingInstructions: string | undefined;
	let marginTokens = DEFAULT_MARGIN_TOKENS;
	let current: CompactionRequest | undefined;
	let unpublish: (() => void) | undefined;
	let detachAbort: (() => void) | undefined;
	let deferredOnly: (() => boolean) | undefined;
	let nativeOutcome: "completed" | "aborted" | undefined;
	const nativeContinuation = new NativeCompactionContinuation();
	const foreground = new ForegroundResume(pi);
	const pairs = new PairedNotices();
	const cursor = new CompactionCursor();
	const warnings = new WarningCycles();
	let checkFinalText = false;

	// The legacy pending slot covers the compaction itself, not the gap between
	// its completion and the resumed run. Publish that gap separately so a
	// notification observer never has to take Christina's one-shot claim.
	let held: CompactionRequest | undefined;
	const signalHandoff = (signal: CompactionHandoff) => pi.events.emit(COMPACTION_HANDOFF, signal);
	const hold = (request: CompactionRequest) => {
		held = request;
		signalHandoff({ kind: "hold", request });
	};
	const release = (kind: "cancelled" | "continued" | "resume", text?: string) => {
		const request = held;
		held = undefined;
		if (!request) return;
		if (kind === "resume" && text !== undefined) signalHandoff({ kind, request, text });
		else signalHandoff({ kind: kind === "continued" ? "continued" : "cancelled", request });
	};

	const resetCompactionRequest = () => {
		pending = false;
		compactionStarted = false;
		pendingInstructions = undefined;
		unpublish?.();
		unpublish = undefined;
	};

	const emit = (signal: CompactionSignal) => pi.events?.emit(COMPACTION_REQUEST, signal);
	const cancel = (reason: "aborted" | "failed" | "continued", source?: ExtensionContext) => {
		const request = current;
		if (request) foreground.reset();
		detachAbort?.();
		detachAbort = undefined;
		current = undefined;
		deferredOnly = undefined;
		nativeOutcome = undefined;
		resetCompactionRequest();
		// A delayed callback may outlive the runner. Retire locally in that
		// case; a live runner with a replaced header still owns its old holds.
		if (source && !compactionRunner(source)) {
			held = undefined;
			return;
		}
		release(reason === "continued" ? "continued" : "cancelled");
		if (request) emit({ kind: "cancelled", request, reason });
	};

	// Pi delivers event-bus listeners synchronously up to their first await. Only
	// the first claimant can take this notice, and only while resume is emitted.
	let offered: string | undefined;
	const accept = (ctx: ExtensionContext, signal: AbortSignal | undefined) => {
		const request = compactionIdentity(ctx);
		// SDK prompts can precede the first UI bind. A cut already in the
		// journal at acceptance cannot fulfill a newly authorized request.
		binding ??= request;
		cursor.bind(ctx);
		current = request;
		unpublish = publishCompaction(request);
		hold(request);
		if (current !== request) return;
		// A normal settlement clears ctx.signal. Only an explicit abort of
		// this call revokes it; never sample a later run's signal instead.
		const abort = () => { if (current === request) cancel("aborted", ctx); };
		if (signal) {
			if (signal.aborted) return abort();
			signal.addEventListener("abort", abort, { once: true });
			detachAbort = () => signal.removeEventListener("abort", abort);
		}
		let open = true;
		emit({
			kind: "accepted", request,
			claim(onlyDeferredFollowUps) {
				if (!open || current !== request || deferredOnly) return;
				deferredOnly = onlyDeferredFollowUps;
				return {
					take() {
						if (current !== request) return;
						const text = offered;
						offered = undefined;
						return text;
					},
					cancel: abort,
				};
			},
		});
		open = false;
	};

	const resume = (ctx: ExtensionContext, request: CompactionRequest, text: string, completed = false) => {
		if (current !== request) return;
		if (!matchesCompaction(request, ctx)) return cancel("aborted", ctx);
		resetCompactionRequest();
		nativeOutcome = undefined;
		offered = text;
		emit({ kind: "resume", request });
		const taken = offered === undefined;
		offered = undefined;
		if (current !== request) return;
		// A detached claimant is not permission to send into a different binding.
		if (deferredOnly && !taken) return cancel("failed");
		detachAbort?.();
		detachAbort = undefined;
		current = undefined;
		deferredOnly = undefined;
		release("resume", text);
		if (taken || (completed && foreground.defer(request, ctx, text))) return;
		pi.sendUserMessage(text, { deliverAs: "followUp" });
	};

	// Idle-only. agent_settled is emitted after the run flag is cleared, so
	// compact()'s internal abort does not cancel an assistant response.
	const startQueuedCompaction = (ctx: ExtensionContext) => {
		const request = current;
		if (!pending || compactionStarted || !request) return;
		if (!ctx.isIdle()) {
			if (deferredOnly) cancel("failed");
			return;
		}
		compactionStarted = true;
		nativeContinuation.cancel();
		try {
			ctx.compact({
				customInstructions: pendingInstructions,
				onComplete: () => resume(ctx, request, buildCompactionCompletedNotice(new Date().toISOString()), true),
				// A failed compaction still needs the original continuation. An abort
				// invalidates this request in session_compact_failed before onError.
				onError: () => resume(ctx, request,
					"[System Notice: The requested context compaction failed or was aborted, so no compaction took " +
						"place. Continue your work normally; you may call request_compaction again at the next clean " +
						"boundary if the forewarning is still relevant.]",
				),
			});
		} catch {
			if (current === request) cancel("failed");
		}
	};

	pi.registerCommand(COMMAND, {
		description: t("forewarn.description"),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed.length === 0) {
				ctx.ui.notify(t("forewarn.current", { tokens: marginTokens.toLocaleString("en-US") }), "info");
				return;
			}
			const value = Number(trimmed);
			if (!Number.isInteger(value) || value <= 0) {
				ctx.ui.notify(t("forewarn.invalid"), "warning");
				return;
			}
			marginTokens = value;
			ctx.ui.notify(t("forewarn.set", { tokens: marginTokens.toLocaleString("en-US") }), "info");
		},
	});

	// User-visible marker. Custom entries never enter the LLM context; this is
	// display-only and folds away with the rest of the transcript.
	pi.registerEntryRenderer(ENTRY_TYPE, (_entry, _options, theme) => {
		return new Text(theme.fg("warning", `… ${t("forewarn.asking")}`), 0, 0);
	});

	pi.registerTool({
		name: TOOL_NAME,
		// Only an outer tool result participates in Pi's terminate decision.
		// Keep this declaration reachable directly even in codemode-only mode.
		exposure: "model-only",
		label: "Request Compaction",
		description:
			"Trigger context compaction. Callable at any time; prefer clean boundaries such as completed milestones " +
			"or major task nodes, so compaction never splits an atomic piece of work. When the environment issues " +
			"a compaction forewarning (<system-reminder> about the approaching context limit), wrap up and call this " +
			"promptly. Call this tool by itself. It ends the current turn; compaction starts after the run goes idle, " +
			"and you will be resumed once compaction finishes.",
		promptSnippet: "trigger context compaction at a clean task boundary or milestone, or promptly when the forewarning asks you to wrap up",
		promptGuidelines: [
			"Call request_compaction alone, as the last action of the turn. It ends the turn; do not pair it with other tool calls.",
		],
		parameters: Type.Object({
			next_steps: Type.Optional(
				Type.String({
					description:
						"Brief summary of remaining tasks and upcoming plans to preserve into the compaction summary and resume afterwards.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (pending || current) {
				// Same-batch duplicates must also terminate. One non-terminating
				// result keeps the whole batch alive and the run continues.
				return {
					content: [{ type: "text", text: "Compaction was already requested and is still in progress. No action needed." }],
					details: {},
					terminate: true,
				};
			}
			pending = true;
			const nextSteps = (params as { next_steps?: string }).next_steps?.trim();
			pendingInstructions = nextSteps
				? `Prioritize preserving the current progress and these remaining tasks: ${nextSteps}`
				: undefined;
			accept(ctx, signal ?? ctx.signal);

			return {
				content: [{
					type: "text",
					text: "Compaction is queued. This turn ends now. Context will be compacted once the run is idle, " +
						"and you will then be resumed to continue your work.",
				}],
				details: {},
				terminate: true,
			};
		},
	});

	const bindBranch = (ctx: ExtensionContext, rebind = false) => {
		// A UI bind may fall between a boundary commit and its observation.
		// Do not consume that cut or retire the original callback/claim.
		if (!rebind) {
			foreground.reset();
			pairs.reset();
			cursor.bind(ctx);
		}
		const previousCycle = warnings.details().compactionId;
		warnings.bind(ctx);
		// bindExtensions re-emits startup even during a run. Keep the live
		// receipt on that UI-only path; a new runner must use the journal.
		if (!rebind || previousCycle !== warnings.details().compactionId) {
			steers.clear();
			armed = warnings.hasCurrent(ctx);
			checkFinalText = false;
		}
		if (!rebind) {
			cancel("aborted");
			nativeContinuation.reset();
		}
	};
	pi.on("session_start", (_event, ctx) => {
		bindBranch(ctx, matchesCompaction(binding, ctx));
		binding = compactionIdentity(ctx);
	});
	pi.on("session_tree", (_event, ctx) => bindBranch(ctx));

	pi.on("session_shutdown", () => {
		binding = undefined;
		foreground.reset();
		pairs.reset();
		steers.clear();
		cancel("aborted");
	});
	pi.on("agent_start", () => {
		if (nativeOutcome) cancel("continued");
		nativeContinuation.cancel();
	});
	pi.on("turn_start", () => steers.startTurn());
	pi.on("message_start", (event) => {
		const { message } = event;
		if (steers.size && (message.role === "user" || message.role === "custom")) {
			// Only the original details object acknowledges this enqueue.
			steers.observeStart(message, message.role === "custom" && message.customType === WARNING_TYPE
				? message.details : undefined);
			if (!steers.size) armed = true;
		}
		if (event.message.role === "user" || event.message.role === "assistant") {
			if (nativeOutcome) cancel("continued");
			nativeContinuation.cancel();
		}
	});
	pi.on("input", (event, ctx) => {
		// A reserved follow-up arriving during native summarization is not a
		// turn. Preserve the request evidence until actual delivery above.
		if (deferredOnly && event.streamingBehavior === "followUp") return;
		return nativeContinuation.handleInput(event.source, event.text) ?? foreground.input(event, ctx);
	});
	pi.on("turn_end", (event, ctx) => {
		// Observe the raw completed response even if a later boundary handler
		// omits it. Length is a continuation signal, not a cleanup condition.
		nativeContinuation.recordTurn(event.message, TOOL_NAME);
		if (event.message.role !== "assistant") return;

		// A tool batch needs steering before Pi polls the queue. A final text
		// reply does not: defer its estimate until all turn_end context edits
		// (including thinking-only omissions) have actually been committed.
		checkFinalText = event.toolResults.length === 0 && event.message.stopReason === "stop" &&
			!event.message.content.some(block => block.type === "toolCall");
		if (event.toolResults.length > 0) checkForewarning(ctx, true);
	});
	// Pi refreshes its preview between boundary handlers. The earlier handler
	// only saw the queue *before* our steer, not the head Pi will actually poll.
	pi.on("turn_end", event => {
		if (steers.size) steers.observeQueue(event.context.pendingMessages);
	});
	pi.on("agent_before_settle", event => {
		if (steers.size) steers.observeQueue(event.context.pendingMessages);
	});
	pi.on("agent_end", (_event, ctx) => {
		observeCompaction(ctx, "boundary", false);
		if (checkFinalText) checkForewarning(ctx, false);
		checkFinalText = false;
	});
	pi.on("session_before_compact", (event, ctx) => {
		projectSummary(event);
		const { preparation, branchEntries } = event;
		// Pi prepares summaries without running context. A committed boundary may
		// still be unobserved, so use the prepared branch without advancing live state.
		const cycles = new WarningCycles();
		cycles.bind(ctx, branchEntries);
		for (const field of ["messagesToSummarize", "turnPrefixMessages"] as const) {
			const messages = preparation[field];
			if (messages.some(message => cycles.obsolete(message))) {
				preparation[field] = messages.filter(message => !cycles.obsolete(message));
			}
		}
	});
	pi.on("context", ({ messages }, ctx) => {
		observeCompaction(ctx, "boundary", false);
		const missing = !pending && steers.size ? steers.projectMissing()[0] : undefined;
		if (!missing && !messages.some(message => warnings.obsolete(message) ||
			(message.role === "custom" && message.customType === COMPLETION_TYPE))) return;
		const visible = pairs.project(messages.filter(message => !warnings.obsolete(message)), ctx);
		if (missing) {
			// A passive append survives reload but only flushes after this turn.
			// Bridge the exact notice into this natural request without re-queuing
			// or displacing a new user prompt from the end of the request.
			pi.sendMessage(missing, { triggerTurn: false });
			steers.clear();
			armed = true;
			let index = visible.length;
			while (index && visible[index - 1].role === "user") index--;
			visible.splice(index, 0, { ...missing, role: "custom", timestamp: Date.now() });
		}
		return { messages: visible };
	});

	pi.on("agent_settled", (event, ctx) => {
		observeCompaction(ctx, "boundary", false);
		if (event.aborted || nativeOutcome === "aborted") {
			nativeContinuation.cancel();
			cancel("aborted");
			return;
		}
		if (pending) {
			startQueuedCompaction(ctx);
			return;
		}
		let submit: ((text: string) => void) | undefined;
		const notice = nativeContinuation.takeNoticeAtSettlement({
			aborted: event.aborted,
			idle: ctx.isIdle(),
			hasPendingMessages: ctx.hasPendingMessages() && !deferredOnly?.(),
		}, new Date().toISOString(), assistant => {
			if (current || !held || nativeOutcome !== "completed" || !matchesCompaction(held, ctx)) return false;
			submit = reserveNativeSupplement(held, assistant);
			return !!submit;
		});
		if (nativeOutcome === "completed" && current) {
			if (notice) resume(ctx, current, notice);
			else cancel("continued");
		} else if (notice) {
			nativeOutcome = undefined;
			release("resume", notice);
			if (submit) submit(notice);
			else pi.sendUserMessage(notice, { deliverAs: "followUp" });
		} else if (nativeOutcome) cancel("continued");
	});

	function checkForewarning(ctx: ExtensionContext, steer: boolean): void {
		if (armed || steers.size || pending) return;
		const usage = ctx.getContextUsage();
		// tokens is null right after a compaction, before the next LLM response.
		if (!usage || usage.tokens === null) return;

		// The effective settings already exclude untrusted project settings.
		// Reuse Pi's resolver for validation, model overrides, and defaults;
		// inMemory does not consult project settings or the trust store on disk.
		const settings = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);
		if (!settings.enabled) return;
		const autoThreshold = usage.contextWindow - settings.reserveTokens;
		if (!Number.isSafeInteger(autoThreshold) || autoThreshold <= 0) return;

		// Only replace an unreachable warning point. Keep the configured margin
		// for other models, even when it exceeds a quarter of their budget.
		const effectiveMargin = marginTokens >= autoThreshold ? Math.floor(autoThreshold / 4) : marginTokens;
		const warningThreshold = autoThreshold - effectiveMargin;
		// A sub-token fallback leaves an empty interval, not an early warning.
		if (!(usage.tokens > warningThreshold && usage.tokens <= autoThreshold)) return;

		const details = warnings.details();
		const notice = {
			customType: WARNING_TYPE,
			// Pi journals details but not the delivery options. Keep the original
			// steer ticket intact; only a final-text warning is passive at issuance.
			details: steer ? details : { ...details, triggerTurn: false },
			content: buildReminder(effectiveMargin, new Date().toISOString()),
			display: false,
		};
		pi.appendEntry(ENTRY_TYPE, { tokens: usage.tokens, contextWindow: usage.contextWindow });
		pi.sendMessage(notice, steer ? { deliverAs: "steer" } : { triggerTurn: false });
		if (steer) steers.track(notice.details, notice);
		else armed = true;
	}

	// A draft committed by turn_end/agent_before_settle has no session_compact
	// event in Pi 1.11. It fulfils a queued request but does not itself imply
	// a recovery retry. If Pi continues, message_start cancels the extra wake.
	function observeCompaction(ctx: ExtensionContext, reason: string, willRetry: boolean): void {
		if (held && !matchesCompaction(held, ctx)) return cancel("aborted");
		const id = cursor.take(ctx);
		if (!id) return;
		warnings.bind(ctx);
		if (reason === "manual" && !willRetry && compactionStarted && current && !deferredOnly && ctx.mode === "tui") {
			foreground.open(current, id);
		}
		const requestQueued = pending && !compactionStarted;
		const supplement = nativeContinuation.observeCompaction({ id, reason, willRetry }, requestQueued);
		if (requestQueued || supplement) {
			nativeOutcome = "completed";
			if (!held) hold(compactionIdentity(ctx));
		}
		steers.clear();
		armed = false;
		checkFinalText = false;
		resetCompactionRequest();
	}
	pi.on("session_compact", (event, ctx) => observeCompaction(ctx, event.reason, event.willRetry));
	pi.on("session_compact_failed", (event) => {
		nativeContinuation.cancel();
		// Pi reports ctx.compact() as manual and emits this event before onError.
		// Invalidate its callback on cancellation. A failed native compaction did
		// not fulfill the request: keep its instructions until settlement.
		if (!event.aborted) return;
		if (deferredOnly && pending && !compactionStarted && event.reason !== "manual") {
			// Pi checks its queues again after a failed native summary. Keep the
			// reservation through that poll; settlement will release it without a run.
			nativeOutcome = "aborted";
			return;
		}
		cancel("aborted");
	});
}
