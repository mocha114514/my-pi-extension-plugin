import { join } from "node:path";
import {
	SettingsManager,
	type ContextEvent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import { CompactionCursor } from "../shared/compaction-request.ts";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import {
	addTip,
	applyTemplates,
	emptyState,
	parseTipsState,
	removeTip,
	updateTip,
	type TipsState,
	type LoadedTemplate,
} from "./model.ts";
import { openTipsPanel } from "./panel.ts";
import { createTipIssuer } from "./receipt.ts";
import { readTemplate, selectTemplates } from "./templates.ts";

/**
 * Session-level reminders, managed by the AI tool or the /m-tips panel.
 * Template entries are read-only; session entries are editable. Full immutable
 * snapshots preserve session tips and source provenance across reload, resume,
 * and compaction. Templates are re-matched automatically, never written back.
 *
 * Delivery is passive. Idle edits flush before the next prompt, placing the
 * reminder before the user entry in the session tree. Within an existing run,
 * the next request picks up staged changes without waiting for another prompt.
 * Tool edits and successful compactions send a passive notice. Milestones use
 * committed occupancy before the next request or at final settlement, never
 * the turn's draft projection.
 */

const COMMAND = "m-tips";
const TOOL_NAME = "tips";
// Keep the entry type stable so existing sessions remain discoverable; data is versioned separately.
const ENTRY_TYPE = "mpep.tips.state.v1";
const REMINDER_TYPE = "tips-reminder";
const REMINDER_SECTION_HEADER = "Session reminders (tips):";
const REMINDER_FOOTER =
	"Manage session-owned reminders with the `tips` tool (add / list / update / remove) only when the user asks. Template reminders are read-only and automatically matched by startup directory and provider/model ID. Use /m-tips to view them or edit session reminders.";
const MILESTONES = [0.25, 0.5, 0.75] as const;

/** Render the canonical reminder list section shared between emission and branch comparison. */
function renderTipsSection(state: TipsState): string {
	const lines = state.tips.length > 0
		? state.tips.map(tip => `${tip.id}. ${tip.source === "template" ? "[template, read-only] " : ""}${tip.content}`)
		: ["No tips remain in this session. All tips in earlier notices are withdrawn."];
	return `${REMINDER_SECTION_HEADER}\n${lines.join("\n")}`;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } =>
			typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string",
		)
		.map(part => part.text)
		.join("");
}

/** Extract the reminder list block from a persisted custom_message for branch parity checks. */
function extractTipsSection(content: unknown): string | null {
	const text = contentToText(content);
	const start = text.indexOf(REMINDER_SECTION_HEADER);
	if (start < 0) return null;
	const footerIndex = text.indexOf(`\n\n${REMINDER_FOOTER}`, start);
	const endIndex = footerIndex >= 0 ? footerIndex : text.indexOf("\n</system-reminder>", start);
	return (endIndex >= 0 ? text.slice(start, endIndex) : text.slice(start)).trim();
}

/** Model-facing reminder text: always English, it is an instruction, not UI copy. */
function buildReminder(state: TipsState, reason: string, issuedAt: string): string {
	return [
		"<system-reminder>",
		"This is an automated notice injected by the local environment (tips extension), not a message from the user. It is passive background information: do NOT treat it as a new task and do NOT reply to it; simply keep the following session-level reminders in mind for the rest of this session.",
		`This notice was issued at ${issuedAt}. If any earlier copy of this tips reminder exists in the conversation history, that copy is OBSOLETE — only this newest copy reflects the current reminders.`,
		`Reason for this notice: ${reason}.`,
		"",
		renderTipsSection(state),
		"",
		REMINDER_FOOTER,
		"</system-reminder>",
	].join("\n");
}

/** Include provenance so the model can choose editable IDs without guessing. */
function formatTips(state: TipsState): string {
	if (state.tips.length === 0) return "No tips recorded for this session yet.";
	return state.tips.map(tip =>
		`${tip.id}. [${tip.source === "template" ? `read-only: ${tip.template}` : "session"}] ${tip.content}`,
	).join("\n");
}

const createTipsParams = () => Type.Object({
	action: Type.Union([
		Type.Literal("add"),
		Type.Literal("list"),
		Type.Literal("update"),
		Type.Literal("remove"),
	], { description: "add: record a new reminder; list: show all; update: rewrite one by id; remove: delete one by id" }),
	id: Type.Optional(Type.Number({ description: "Tip id, required for update and remove" })),
	content: Type.Optional(Type.String({ description: "Reminder text, required for add and update" })),
});
type TipsArgs = Static<ReturnType<typeof createTipsParams>>;
type TipsReminder = Extract<ContextEvent["messages"][number], { role: "custom" }>;

export default function tipsExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("tips")) return;
	// Each registration owns its reader, even when two sessions share a module.
	const parameters = createTipsParams();
	const issuer = createTipIssuer(parameters);
	let phase: "active" | "detached" | "retired" = "active";
	let binding: { manager: ExtensionContext["sessionManager"]; id: string } | undefined;
	const matches = (ctx: ExtensionContext) =>
		binding?.manager === ctx.sessionManager && binding.id === ctx.sessionManager.getSessionId();
	let state: TipsState = emptyState();
	let currentModel: string | undefined;
	// Coalesce changes until the next input, run start or in-run request.
	let pendingReason: string | null = null;
	const cursor = new CompactionCursor();
	let bridge: TipsReminder | undefined;

	// A retained pre-compaction reminder may still be live; a context_edit can
	// also remove or replace it. Compare the actual projection, not log offsets.
	const needsReminder = (
		ctx: ExtensionContext,
		messages = ctx.sessionManager.buildSessionProjection().messages,
	): boolean => {
		const latest = messages.findLast(
			message => message.role === "custom" && message.customType === REMINDER_TYPE,
		);
		if (latest?.role !== "custom") return state.tips.length > 0;
		return extractTipsSection(latest.content) !== renderTipsSection(state);
	};

	const takePending = (ctx: ExtensionContext, messages?: ContextEvent["messages"]): string | undefined => {
		if (!pendingReason) return;
		const reason = pendingReason;
		pendingReason = null;
		// A previous passive notice can still be in Pi's queue, even when the
		// projected log is empty after a cut. Supersede it with an explicit
		// withdrawal if the last tip disappeared before the queue flushed.
		if (bridge) {
			if (extractTipsSection(bridge.content) === renderTipsSection(state)) return;
			bridge = undefined;
			return reason;
		}
		if (needsReminder(ctx, messages)) return reason;
	};

	const listeners = new Set<() => void>();
	const notifyPanels = () => {
		for (const listener of listeners) listener();
	};
	const modelKey = (model: ExtensionContext["model"]) => model ? `${model.provider}/${model.id}` : undefined;
	// Milestones already fired since the last compaction (or session start).
	const firedMilestones = new Set<number>();
	let milestonePending = false;

	const templateDirectory = join(getCacheDir(), "tips");
	const persist = () => pi.appendEntry(ENTRY_TYPE, state);

	/** Invalid files are reported independently so a valid source remains usable. */
	const resolveTemplates = (ctx: ExtensionContext, model: string | undefined): TipsState => {
		const loaded: LoadedTemplate[] = [];
		try {
			const selection = selectTemplates(templateDirectory, ctx.cwd, model);
			for (const error of selection.errors) {
				ctx.ui.notify(t("tips.templateError", { error: `${error.filename}: ${error.message}` }), "warning");
			}
			for (const conflict of selection.conflicts) {
				ctx.ui.notify(t("tips.templateConflict", {
					kind: conflict.kind,
					target: conflict.target,
					files: conflict.filenames.join(", "),
				}), "error");
			}
			for (const source of selection.templates) {
				try {
					loaded.push({ ...source, contents: readTemplate(templateDirectory, source.filename) });
				} catch (error) {
					ctx.ui.notify(t("tips.templateError", { error: `${source.filename}: ${String(error)}` }), "warning");
				}
			}
		} catch (error) {
			ctx.ui.notify(t("tips.templateError", { error: String(error) }), "warning");
		}
		// Never retain a previous model's template when the new selection is empty or invalid.
		return applyTemplates(state, loaded);
	};

	/** Restore session-owned entries, then resolve sources against the current environment. */
	const bind = (ctx: ExtensionContext, model = ctx.model): boolean => {
		binding = { manager: ctx.sessionManager, id: ctx.sessionManager.getSessionId() };
		currentModel = modelKey(model);
		cursor.bind(ctx);
		bridge = undefined;
		milestonePending = false;
		firedMilestones.clear();
		state = emptyState();
		const entry = ctx.sessionManager.getEntries().findLast(candidate =>
			candidate.type === "custom" && candidate.customType === ENTRY_TYPE,
		);
		let migrated = false;
		if (entry?.type === "custom") {
			try {
				state = parseTipsState(entry.data);
				migrated = (entry.data as { version?: number }).version !== 3;
			} catch {
				ctx.ui.notify(t("tips.restoreError"), "warning");
			}
		}
		const previous = state;
		state = resolveTemplates(ctx, currentModel);
		if (!entry || migrated || state !== previous) persist();
		issuer.reset(ctx.sessionManager, state);
		notifyPanels();
		// A panel edit can be durable before its passive notice is sent. Reload
		// must recover that pending delivery even if no template changed.
		return needsReminder(ctx);
	};

	const ensureBound = (ctx: ExtensionContext) => {
		if (phase !== "active") throw new Error("The tips extension is no longer active.");
		if (!matches(ctx)) {
			pendingReason = null;
			if (bind(ctx)) pendingReason = "Tips templates were automatically matched";
		}
	};

	/**
	 * Direct delivery path for mid-run updates, milestones, and compaction.
	 * triggerTurn: false appends to the session tree WITHOUT starting a turn.
	 */
	const injectReminder = (reason: string, includeEmpty = false, milestone = false) => {
		if (state.tips.length === 0 && !includeEmpty) return;
		const content = buildReminder(state, reason, new Date().toISOString());
		const reminder: TipsReminder = {
			role: "custom",
			customType: REMINDER_TYPE,
			content,
			display: false,
			timestamp: Date.now(),
		};
		const delivered = issuer.before(content, milestone);
		pi.sendMessage(reminder, { triggerTurn: false });
		delivered?.();
		return reminder;
	};

	/** Persist a new snapshot and notify open panels before delivering or staging a notice. */
	const commitState = (next: TipsState) => {
		pi.appendEntry(ENTRY_TYPE, next);
		state = next;
		issuer.reset(binding?.manager, state);
		notifyPanels();
	};

	/** Persist and deliver immediately (used by the AI tool mid-turn). */
	const commit = (next: TipsState, reason: string) => {
		commitState(next);
		bridge = undefined;
		pendingReason = null;
		// An empty update must explicitly invalidate reminders already present in context.
		injectReminder(reason, true);
	};

	/** Persist immediately, then coalesce edits until Pi prepares the next request. */
	const stageCommit = (ctx: ExtensionContext, next: TipsState, reason: string) => {
		commitState(next);
		// When clearing tips, check the previous notice before a cut can hide it.
		// As in takePending, a queued notice takes precedence over the log.
		const needed = next.tips.length > 0 || needsReminder(ctx, bridge ? [bridge] : undefined);
		pendingReason = needed ? reason : null;
	};

	const checkMilestones = (ctx: ExtensionContext) => {
		if (!milestonePending) return;
		milestonePending = false;
		if (!state.tips.length || firedMilestones.size === MILESTONES.length) return;
		const usage = ctx.getContextUsage();
		// tokens is null right after a compaction until the next LLM response.
		if (!usage || usage.tokens === null) return;
		// The live snapshot already excludes untrusted project settings. Reuse Pi's
		// resolver for model overrides and defaults without opening any settings files.
		const settings = SettingsManager.inMemory({ compaction: pi.getSettings().compaction });
		const effectiveWindow = usage.contextWindow - settings.getCompactionReserveTokens(ctx.model);
		if (effectiveWindow <= 0) return;
		const ratio = usage.tokens / effectiveWindow;
		const crossed = MILESTONES.filter(m => ratio >= m && !firedMilestones.has(m));
		if (crossed.length === 0) return;
		const percent = Math.round(crossed[crossed.length - 1] * 100);
		const reminder = injectReminder(
			`Context usage has reached about ${percent}% of the configured context window ` +
			`(${usage.tokens.toLocaleString("en-US")} / ${effectiveWindow.toLocaleString("en-US")} tokens)`,
			/* includeEmpty */ false, /* milestone */ true,
		);
		// This notice already contains every staged change.
		pendingReason = null;
		for (const m of crossed) firedMilestones.add(m);
		return reminder;
	};

	pi.registerTool({
		name: TOOL_NAME,
		label: "Tips",
		description:
			"Manage session-level reminders that stay in effect for the whole session. " +
			"IMPORTANT: only call this tool when the user explicitly asks you to record " +
			"certain points or items into tips; by default you must NOT call it on your " +
			"own initiative. " +
			"When the user asks, use this to record durable notes (e.g. \"do not over-test\", " +
			"\"always summarize in Chinese\") that must survive context compaction. " +
			"The tips extension re-injects all current reminders into your context at 25% / 50% / 75% " +
			"of the compaction window and right after every successful compaction, so they are never forgotten. " +
			"Template-imported tips are read-only: update/remove can only change session-owned tips. " +
			"Templates are matched automatically by startup directory and provider/model ID. The user can view them or edit session tips via /m-tips.",
		parameters,
		async execute(_toolCallId, args: TipsArgs, _signal, _onUpdate, ctx) {
			ensureBound(ctx);
			switch (args.action) {
				case "add": {
					const next = addTip(state, args.content ?? "");
					const tip = next.tips[next.tips.length - 1];
					commit(next, "A session tip was added at the user's request");
					return {
						content: [{ type: "text", text: `Tip #${tip.id} recorded.\n\n${formatTips(state)}` }],
						details: { tip, tips: state.tips },
					};
				}
				case "list":
					return {
						content: [{ type: "text", text: formatTips(state) }],
						details: { tips: state.tips, templates: state.templates },
					};
				case "update": {
					if (args.id === undefined) throw new Error("tips update requires an id");
					commit(updateTip(state, args.id, args.content ?? ""), "A session tip was updated at the user's request");
					const tip = state.tips.find(candidate => candidate.id === args.id)!;
					return {
						content: [{ type: "text", text: `Tip #${tip.id} updated.\n\n${formatTips(state)}` }],
						details: { tip, tips: state.tips },
					};
				}
				case "remove": {
					if (args.id === undefined) throw new Error("tips remove requires an id");
					const tip = state.tips.find(candidate => candidate.id === args.id);
					commit(removeTip(state, args.id), "A session tip was removed at the user's request");
					return {
						content: [{ type: "text", text: `Tip #${args.id} removed.\n\n${formatTips(state)}` }],
						details: { removed: tip, tips: state.tips },
					};
				}
			}
		},
		renderCall: (args, theme) =>
			new Text(theme.fg("accent", `tips · ${args.action}${args.id !== undefined ? ` #${args.id}` : ""}`), 0, 0),
	});

	pi.registerCommand(COMMAND, {
		description: t("tips.command"),
		async handler(_args, ctx) {
			ensureBound(ctx);
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify(t("tips.uiRequired"), "warning");
				return;
			}
			const owner = binding;
			const isCurrent = () => phase === "active" && binding === owner && matches(ctx);
			const requireCurrent = () => {
				if (!isCurrent()) throw new Error("This tips panel belongs to an inactive session");
			};
			await openTipsPanel(ctx, {
				getState: () => state,
				isActive: isCurrent,
				subscribe: listener => {
					listeners.add(listener);
					return () => { listeners.delete(listener); };
				},
				add: content => {
					requireCurrent();
					stageCommit(ctx, addTip(state, content), "The user added a session tip through /m-tips");
				},
				update: (id, content) => {
					requireCurrent();
					stageCommit(ctx, updateTip(state, id, content), "The user edited a session tip through /m-tips");
				},
				remove: id => {
					requireCurrent();
					stageCommit(ctx, removeTip(state, id), "The user removed a session tip through /m-tips");
				},
			});
		},
	});

	pi.on("session_start", (event, ctx) => {
		if (phase === "retired") return;
		phase = "active";
		// bindExtensions can re-emit startup for an existing UI. Its pending
		// reminder, compaction bridge and fired milestones still belong here.
		if (event.reason !== "reload" && matches(ctx)) return;
		pendingReason = null;
		if (bind(ctx)) {
			pendingReason = "Session reminders were restored or updated for the current environment";
		}
	});
	pi.on("model_select", (event, ctx) => {
		if (phase !== "active") return;
		// Use the event payload: during restore, ctx.model can still describe the old model.
		if (!matches(ctx)) {
			pendingReason = null;
			if (bind(ctx, event.model)) {
				pendingReason = "Tips templates were automatically matched for the selected model";
			}
			return;
		}
		const selectedModel = modelKey(event.model);
		if (selectedModel === currentModel) return;
		const next = resolveTemplates(ctx, selectedModel);
		if (next !== state) {
			stageCommit(ctx, next, "The model changed; tips templates were automatically re-matched");
		}
		currentModel = selectedModel;
	});
	pi.on("input", (event, ctx) => {
		if (phase !== "active") return;
		// When idle, inject ahead of the upcoming user entry so /tree navigation
		// never finds tips-reminder trailing the user message.
		if (event.streamingBehavior || !ctx.isIdle()) return;
		ensureBound(ctx);
		const reason = takePending(ctx);
		if (reason) injectReminder(reason, true);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		if (phase !== "active") return;
		ensureBound(ctx);
		const reason = takePending(ctx);
		if (!reason) return;
		return {
			message: {
				customType: REMINDER_TYPE,
				content: buildReminder(state, reason, new Date().toISOString()),
				display: false,
			},
		};
	});
	pi.on("session_tree", (_event, ctx) => {
		if (phase !== "active") return;
		ensureBound(ctx);
		cursor.bind(ctx);
		bridge = undefined;
		milestonePending = false;
		issuer.reset(ctx.sessionManager, state);
		pendingReason = needsReminder(ctx) ? "Session tips were restored for this branch" : null;
	});
	pi.on("session_shutdown", ({ reason }) => {
		if (phase === "retired") return;
		phase = reason === "reload" || reason === "quit" ? "retired" : "detached";
		issuer.reset();
		binding = undefined;
		currentModel = undefined;
		pendingReason = null;
		bridge = undefined;
		state = emptyState();
		milestonePending = false;
		firedMilestones.clear();
		notifyPanels();
		listeners.clear();
	});
	pi.on("turn_end", (event, ctx) => {
		// Pi commits every handler's drafts *after* turn_end. Only record the
		// completed turn here; reading usage now would charge omitted messages.
		if (phase !== "active") return;
		ensureBound(ctx);
		milestonePending = event.outcome === "completed" && event.message.role === "assistant";
	});

	const observeCompaction = (ctx: ExtensionContext) => {
		ensureBound(ctx);
		if (!cursor.take(ctx)) return;
		// The new cycle's reminder supersedes any outstanding old milestone.
		milestonePending = false;
		firedMilestones.clear();
		// A committed cut can hide the reminder that prompted a pending withdrawal.
		const withdraw = state.tips.length === 0 && (pendingReason !== null || needsReminder(ctx));
		pendingReason = null;
		issuer.reset(ctx.sessionManager, state);
		bridge = injectReminder("This is the post-compaction reminder: the context was just compacted", withdraw);
	};
	pi.on("session_compact", (_event, ctx) => {
		if (phase === "active") observeCompaction(ctx);
	});
	pi.on("context", (event, ctx) => {
		if (phase !== "active") return;
		observeCompaction(ctx);
		// During a run Pi defers passive delivery. Bridge the same notice into
		// this request (and retries) until its durable copy reaches context.
		bridge = checkMilestones(ctx) ?? bridge;
		// Tool continuations and retries skip input and before_agent_start.
		const reason = takePending(ctx, event.messages);
		if (reason) bridge = injectReminder(reason, true);
		const reminder = bridge;
		if (!reminder) return;
		if (event.messages.some(message => message.role === "custom" &&
			message.customType === reminder.customType && message.content === reminder.content)) {
			bridge = undefined;
			return;
		}
		return { messages: [...event.messages, reminder] };
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (phase !== "active") return;
		observeCompaction(ctx);
		checkMilestones(ctx);
		bridge = undefined;
	});
}
