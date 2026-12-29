/**
 * Christina Mode MPEP extension.
 *
 * Transforms an interactive TUI Pi session into a human-friendly christina &
 * translation front end supervising a roster of independent `pi --mode rpc` workers.
 *
 * Key behavior:
 *   - Inactive in headless print/RPC modes and inside the spawned worker itself
 *     (`MPEP_CHRISTINA_WORKER=1`).
 *   - Reads `mpep-cache/christina-mode/christina-mode.md` once per session start / reload.
 *   - Places the static `<Christina_mode>` instructions in the system prompt's
 *     `addendum` slot (right after the core prompt, before AGENTS.md) without
 *     invalidating prompt caching.
 *   - Injects passive `<christina-mode-remind>` notices at configured effective
 *     compaction-window percentage milestones and after compaction.
 *   - Automatically starts (or resumes in idle standby) the symbiotic worker on
 *     session start, hands live instances across reload, and reaps them on shutdown.
 */

import { randomUUID } from "node:crypto";
import type { TUI } from "@earendil-works/pi-tui";
import {
	SettingsManager, type ExtensionAPI, type ExtensionContext, type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getAskBridge } from "../shared/ask.ts";
import { hasPendingCompaction } from "../shared/compaction-request.ts";
import { centeredPopup } from "../shared/editor/border.ts";
import { canUsePopup, claimPopup, popupPress, type PopupVisit } from "../shared/exclusive-popup.ts";
import { t } from "../shared/i18n/index.ts";
import { SteerReceipts } from "../shared/steer-receipts.ts";
import { buildReminderMilestones, loadChristinaConfig, type ChristinaConfig } from "./config.ts";
import { FleetSession, refreshFleetWorker } from "./foreground/fleet-session.ts";
import { ApprovalProjection } from "./foreground/approval-projection.ts";
import { wakeupReview } from "./foreground/wakeup-validity.ts";
import { NOTICE_TYPE, ReportDelivery } from "./foreground/report-delivery.ts";
import { inspectPiRuntime, reviewedReportRuntime } from "./worker/launch/pi-runtime.ts";
import {
	LAUNCH_CWD, adoptRetainedFleet, attachGlobalSignalHandlers, claimForeground, clearParkedFleets, departingHandoffs,
	forgetForegroundArchive, forgetHandoff, foregroundStorageKey, getSharedLifecycle, matchesForeground,
	maybeDetachGlobalSignalHandlers, parkedForeground, parkFleet, pendingFleetHandoff, pendingForegroundStop,
	prepareFleetReports, purgePreservedEphemeralKeys, releaseForeground, retireFleet, suspendForeground, waitForForegroundStop,
	watchPausedForeground, type ForegroundOwner, type ParkedFleet,
} from "./foreground/lifecycle.ts";
import {
	readSessionChristinaState, resolveInitialChristinaEnabled, SESSION_STATE_ENTRY, type SessionChristinaStateEntry,
} from "./foreground/session-state.ts";
import { ChristinaModePanel, type ChristinaModePanelOptions } from "./ui/panel.ts";
import { buildLegacyWindowsWorkerSessionKey, legacyWorkerSessionKeys } from "./paths.ts";
import { loadChristinaPreferences, saveChristinaPreferences } from "./preferences.ts";
import {
	buildRosterReadyEvent,
	CHRISTINA_TOOL_NAME_SET,
	formatToolErrorJson,
	formatWakeupBatchJson,
	isChristinaToolEnvelopeText,
	isChristinaWorkerNoticeEvent,
	type ChristinaNoticeEvent,
	type ChristinaRosterReadyEvent,
	type ChristinaToolName,
	type ChristinaWorkerNoticeEvent,
} from "./protocol.ts";
import { notifyRadiusPayg } from "../subagent/radius.ts";
import { TREE_INSTANCE_PROTOCOL } from "./roster/slots.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "./tools.ts";
import { createChristinaBorderBadge, type ChristinaBorderBadgeHandle } from "./ui/widget.ts";
import { normalizeWorkerName } from "./roster/worker-name.ts";
import { sampleForegroundLaunch, verifyForegroundApiKey } from "./worker/launch/settings.ts";
import {
	isSamePath,
	CHRISTINA_COMPACT_PREFIX,
	CHRISTINA_TRUSTED_CWD_ENV,
	CHRISTINA_WORKER_ENV,
	ChristinaWorkerManager,
	type ChristinaWorkerHooks,
	type WorkerLaunchOverrides,
} from "./worker/index.ts";
import { recordEphemeralRosterCleanupOnExit, recoverEphemeralRosterCleanup } from "./worker/session/ephemeral-cleanup.ts";
import { registerWorkerAskAvailability } from "./worker/control/ask-availability.ts";
import { registerWorkerNavigation } from "./worker/navigation/commands.ts";
import { registerWorkerReleaseGuard } from "./worker/release/guard.ts";
import { registerWorkerReport } from "./worker/report-tool.ts";
import { registerWorkerTaskBoundaries } from "./worker/task-queue/boundaries.ts";

export { resolveInitialChristinaEnabled } from "./foreground/session-state.ts";

const WORKER_APIS_SLOT = Symbol.for("mpep.christina-mode.worker-apis.v1");
const globals = globalThis as unknown as Record<symbol, unknown>;
const registeredWorkerApis = (globals[WORKER_APIS_SLOT] ??= new WeakSet<object>()) as WeakSet<object>;

const REMIND_TYPE = "mpep-christina-remind";
const CHRISTINA_TOOL_NAMES = CHRISTINA_TOOL_NAME_SET;

// Hot adoption keeps the same live fleet; a new session (even with the same
// archive key) must not inherit any in-flight or missed foreground messages.
type WakeupSteer = { issuedAt: string; notices: ChristinaWorkerNoticeEvent[] };
const STEERS_SLOT = Symbol.for("mpep.christina-mode.steer-receipts.v1");
const fleetSteers = (globals[STEERS_SLOT] ??= new WeakMap()) as WeakMap<FleetSession, SteerReceipts<WakeupSteer>>;

// Only the empty details object crosses Pi. Its identity survives until
// message_end, where Pi can still replace a custom message before persistence.
// Keep the whole ordered batch here, not just the subset eligible for recovery.
type PendingWakeup = { issuedAt: string; notices: ChristinaNoticeEvent[] };
type Delivery = {
	tickets: WeakMap<object, PendingWakeup>;
	unverified: WakeupSteer[];
	projected: number;
};
const DELIVERY_SLOT = Symbol.for("mpep.christina-mode.pending-wakeups.v1");
const deliveries = (globals[DELIVERY_SLOT] ??= new WeakMap()) as WeakMap<FleetSession, Delivery>;

function wakeupTicket(fleet: FleetSession, batch: PendingWakeup, passive: boolean): object {
	const ticket = {};
	if (!passive) {
		let delivery = deliveries.get(fleet);
		if (!delivery) {
			delivery = { tickets: new WeakMap(), unverified: [], projected: 0 };
			deliveries.set(fleet, delivery);
		}
		delivery.tickets.set(ticket, batch);
	}
	fleet.reportDelivery?.track(ticket, batch.issuedAt, batch.notices, notice => fleet.reportEventId(notice));
	return ticket;
}

function correlated(fleet: FleetSession, notices: ChristinaNoticeEvent[]) {
	return notices.filter((notice): notice is ChristinaWorkerNoticeEvent =>
		isChristinaWorkerNoticeEvent(notice) && !!fleet.noticeEventId(notice) && !fleet.reportEventId(notice));
}

function finalizeWakeup(fleet: FleetSession, ticket: object, message: { content: unknown }): string | undefined {
	const delivery = deliveries.get(fleet);
	const batch = delivery?.tickets.get(ticket);
	if (!delivery || !batch) return;
	delivery.tickets.delete(ticket);
	const { notices, issuedAt } = batch;
	const review = wakeupReview(fleet);
	const reviewed = notices.filter(review.live);
	const live = fleet.reportDelivery?.finalize(ticket, reviewed, message) ?? reviewed;
	if (review.unavailable) {
		// Only legacy events use context projection. Durable receipts have
		// their own exact retry path and must not enter the model twice.
		delivery.unverified.push({ issuedAt, notices: correlated(fleet, notices) });
	}
	if (live.length !== notices.length) return formatWakeupBatchJson(live, issuedAt);
}

function projectMissingWakeups(
	fleet: FleetSession, manager: ExtensionContext["sessionManager"], approvals: ApprovalProjection,
): string[] {
	const steers = fleetSteers.get(fleet);
	const delivery = deliveries.get(fleet);
	const missing = steers?.projectMissing() ?? [];
	if (delivery) delivery.projected = 0;
	const projected = approvals.project(fleet, manager, missing, delivery?.unverified ?? []);
	if (!projected) {
		steers?.deferProjection();
		return [];
	}
	if (delivery) delivery.projected = delivery.unverified.length;
	return projected;
}

function relatedStorageKeys(key: string, file: string | undefined, legacyWindowsKey: string | undefined): ReadonlySet<string> {
	return new Set([key, ...legacyWorkerSessionKeys(key, file, legacyWindowsKey)]);
}

/** An alias is a stop fence, not proof that its w1 is our w1. Replay notices
 * only when their source slots have verified destinations in the store. */
function mapParkedNotices(current: FleetSession, parked: ParkedFleet): ChristinaNoticeEvent[] | undefined {
	if (current.key === parked.key) return parked.notices;
	const store = current.store as typeof current.store & {
		importedWorkerId?(sourceKey: string, sourceWorkerId: string): string | undefined;
	};
	const mapped = new Map<string, string>();
	const find = (id: string) => {
		if (!mapped.has(id)) {
			const target = store.importedWorkerId?.(parked.key, id);
			if (target) mapped.set(id, target);
		}
		return mapped.get(id);
	};
	const notices: ChristinaNoticeEvent[] = [];
	for (const notice of parked.notices) {
		if (!isChristinaWorkerNoticeEvent(notice)) continue;
		const target = find(notice.workerId);
		if (!target) return undefined;
		notices.push(current.remapWorkerNotice(notice, target));
	}
	return notices;
}

/**
 * Replay the current branch's recorded system-message tool deltas (matching Pi's
 * `transcript.ts` order: `toolsRemoved` before `toolsAdded` so schema/description
 * updates to the same tool name retain the tool) and return ONLY still-pending
 * non-christina candidates: tools that are either not yet registered OR registered
 * with `exposure === "hidden"` (e.g. disconnected MCP servers). Explicitly
 * excludes registered, non-hidden tools (such as built-ins deliberately disabled
 * by the user before toggling christina mode).
 */
function findPendingBranchTools(
	ctx: ExtensionContext | undefined,
	pi: ExtensionAPI,
	activeOrRevivedNonChristina: ReadonlySet<string>,
): string[] {
	if (!ctx) return [];
	try {
		const restored = new Set<string>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "system") continue;
			// Apply removals before additions to match Pi's transcript replay semantics.
			for (const tool of entry.message.toolsRemoved ?? []) restored.delete(tool.name);
			for (const tool of entry.message.toolsAdded ?? []) {
				if (!CHRISTINA_TOOL_NAMES.has(tool.name)) restored.add(tool.name);
			}
		}
		if (restored.size === 0) return [];
		const exposureByName = new Map(pi.getAllTools().map(tool => [tool.name, tool.exposure]));
		return [...restored].filter((name) => {
			if (activeOrRevivedNonChristina.has(name)) return false;
			// If the tool is already registered and NOT hidden, it is a visible tool
			// that was deliberately deactivated—never classify it as pending.
			if (exposureByName.has(name) && exposureByName.get(name) !== "hidden") {
				return false;
			}
			return true;
		});
	} catch {
		return [];
	}
}

function buildPeriodicReminderMessage(remindPrompt: string, reason: string, issuedAt: string): string {
	return [
		"<system-reminder>",
		"This is an automated notice injected by the local environment (christina-mode extension), not a message from the user. It is passive background information: do NOT treat it as a new task and do NOT reply to it; simply keep the following guidelines in mind.",
		`This notice was issued at ${issuedAt}. If any earlier copy of this christina-mode reminder exists in the conversation history, that copy is OBSOLETE — only this newest copy reflects the current reminder.`,
		`Reason for this notice: ${reason}.`,
		"",
		remindPrompt,
		"</system-reminder>",
	].join("\n");
}

export default function christinaModeExtension(pi: ExtensionAPI): void {
	if (process.env[CHRISTINA_WORKER_ENV] === "1") {
		if (registeredWorkerApis.has(pi as unknown as object)) return;
		registeredWorkerApis.add(pi as unknown as object);
		registerWorkerAskAvailability(pi);
		const readInstanceId = registerWorkerNavigation(pi);
		registerWorkerReleaseGuard(pi);
		const canReport = registerWorkerTaskBoundaries(pi, undefined, readInstanceId);
		registerWorkerReport(pi, canReport);
		const trustedCwd = process.env[CHRISTINA_TRUSTED_CWD_ENV];
		if (trustedCwd && trustedCwd.length > 0) {
			// Scope inherited foreground project trust strictly to the exact
			// foreground cwd (preserving trailing whitespace on POSIX) rather than
			// passing a process-wide `--approve`, so switching sessions into an
			// untrusted directory inside the worker still honors its trust decision.
			pi.on("project_trust", (event) => {
				if (event.cwd && isSamePath(event.cwd, trustedCwd)) {
					return { trusted: "yes", remember: false };
				}
				return { trusted: "undecided" };
			});
		}
		pi.registerCommand("mpep-christina-compact-idle", {
			description: "Internal christina-mode command: compact worker only if idle.",
			handler: async (args, ctx) => {
				const nonce = args.trim();
				if (!ctx.isIdle() || ctx.hasPendingMessages()) {
					ctx.ui.notify(`${CHRISTINA_COMPACT_PREFIX}${nonce}:busy`, "info");
					return;
				}
				await new Promise<void>((resolve) => {
					let done = false;
					const finish = (status: string) => {
						if (done) return;
						done = true;
						ctx.ui.notify(`${CHRISTINA_COMPACT_PREFIX}${nonce}:${status}`, "info");
						resolve();
					};
					ctx.compact({
						onComplete: () => finish("ok"),
						onError: (err) => finish(`err:${err.message}`),
					});
				});
			},
		});
		return;
	}
	const runtime = Symbol("christina foreground runtime");
	let owner: ForegroundOwner | undefined;
	const watchAtLoad = getSharedLifecycle().owner?.reloadWatch;
	watchAtLoad?.arrive(runtime);
	const identify = (ctx: ExtensionContext, reload: boolean) => {
		const claimed = claimForeground(ctx, runtime, reload);
		watchAtLoad?.identify(runtime, !!claimed);
		if (claimed) {
			claimed.reloadWatch?.finish();
			claimed.reloadWatch = undefined;
		}
		return claimed;
	};

	if (!isPluginEnabled("christina-mode")) {
		// Even while disabled, strip historical christina-mode reminders/notices from
		// replayed transcripts so they never direct a non-christina session, and clean
		// up any preserved ephemeral worker state carried over from a reload before
		// the plugin was disabled.
		pi.on("context", (event) => {
			const filtered = event.messages.filter((msg) => {
				const rec = msg as unknown as { role?: unknown; customType?: unknown };
				return !(rec.role === "custom" && (rec.customType === REMIND_TYPE || rec.customType === NOTICE_TYPE));
			});
			if (filtered.length !== event.messages.length) {
				return { messages: filtered };
			}
		});
		const cleanupDisabledState = async (incomingKey?: string) => {
			const shared = getSharedLifecycle();
			const retiring = shared.fleet ? retireFleet(shared.fleet, false) : undefined;
			// Disabled runtimes cannot restore parked handoffs. Retire their archives through normal cleanup.
			if (shared.activeEphemeralKey) recordEphemeralRosterCleanupOnExit(shared.activeEphemeralKey, LAUNCH_CWD);
			shared.activeEphemeralKey = undefined;
			clearParkedFleets();
			shared.preservedPendingToolsBySession.clear();
			if (owner) owner.activation = undefined;
			for (const sid of [...shared.sessionStateFallback.keys()]) {
				if (!incomingKey || sid !== incomingKey) {
					shared.sessionStateFallback.delete(sid);
				}
			}
			purgePreservedEphemeralKeys();
			maybeDetachGlobalSignalHandlers();
			if (retiring) await waitForForegroundStop(retiring.disposal);
		};
		const releaseDisabledOwner = (claimed: ForegroundOwner) => {
			owner = undefined;
			const cleanup = cleanupDisabledState();
			releaseForeground(claimed);
			return cleanup;
		};
		pi.on("session_start", async (event, ctx) => {
			const previous = owner;
			if ((!ctx.hasUI || ctx.mode !== "tui") && previous?.runtime === runtime &&
				ctx.sessionManager === previous.sessionManager) {
				await releaseDisabledOwner(previous);
				return;
			}
			const claimed = identify(ctx, event.reason === "reload");
			if (!claimed || owner === claimed) return;
			owner = claimed;
			claimed.onInvalidated = () => { void releaseDisabledOwner(claimed); };
			recoverEphemeralRosterCleanup(LAUNCH_CWD);
			await cleanupDisabledState(owner.storageKey);
		});
		pi.on("session_shutdown", async (event, ctx) => {
			const departing = owner;
			if (!departing || departing.runtime !== runtime || departing.sessionManager !== ctx.sessionManager) return;
			if (event.reason === "reload") {
				owner = undefined;
				suspendForeground(departing);
			} else await releaseDisabledOwner(departing);
		});
		return;
	}

	const approvalRequired = isPluginEnabled("delete-guard");
	let activeInSession = false;
	let currentCtx: ExtensionContext | undefined;
	let deferredStart: {
		ctx: ExtensionContext;
		manager: ExtensionContext["sessionManager"];
		key: string;
		reload: boolean;
	} | undefined;
	let paused: { owner: ForegroundOwner; cancel: () => void } | undefined;
	let mountedUi: { ui: ExtensionContext["ui"]; matches(live: ExtensionContext): boolean } | undefined;
	let currentConfig: ChristinaConfig | undefined;
	let fleet: FleetSession | undefined;
	let borderBadge: ChristinaBorderBadgeHandle | undefined;
	let panelOpen = false;
	let panelRoot: ChristinaModePanel | undefined;
	let panelOpenSeq = 0;
	let activePanelToken = 0;
	let closeActivePanel: (() => void) | undefined;
	let sessionToggleInFlight = false;
	let sessionStarting = false;
	let toggleSeq = 0;
	let transcriptLoadoutRestored = false;
	const preservedPendingTools = new Set<string>();
	let currentStateKey: string | undefined;
	let milestones: number[] = [];
	const firedMilestones = new Set<number>();
	let pendingResumeNotice: ChristinaRosterReadyEvent | undefined;
	let promptHookActiveForRun = false;

	// Defer triggerTurn notices while foreground compaction or tree navigation is running.
	let compactionInFlight = false;
	let treeNavInFlight = false;
	const heldNotices: ChristinaNoticeEvent[] = [];
	const approvalProjection = new ApprovalProjection();
	let normalNoticeDeadline: number | undefined;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let scheduledFlushAt = 0;
	let treeNavSafetyTimer: ReturnType<typeof setTimeout> | undefined;

	const LEGACY_WAKE_POLICY_RE = /^(?:<christina-mode-wakeup-policy>\n[\s\S]*?\n<\/christina-mode-wakeup-policy>\n\n)+/;

	// Pi has one foreground agent. Batch simultaneous worker events into one
	// single JSON wakeup_batch envelope without replacing earlier messages.
	const isNormalNotice = (notice: ChristinaNoticeEvent) => notice.eventType === "worker_finished" ||
		(notice.eventType === "worker_late_navigation_receipt" && (notice.outcome === "navigated" || notice.outcome === "noop")) ||
		notice.eventType === "worker_transcript_recovery" || notice.eventType === "worker_supplement";
	const dispatchWakeup = (
		current: FleetSession | undefined, ctx: ExtensionContext, live: ChristinaNoticeEvent[], passive: boolean,
	) => {
		const issuedAt = new Date().toISOString();
		const message = { customType: NOTICE_TYPE, display: false, content: formatWakeupBatchJson(live, issuedAt) };
		// Passive appends bypass message_end but still pass through the
		// original manager. Only durable notices need a ticket there.
		const needsTicket = passive
			? live.some(notice => current?.reportEventId(notice))
			: live.some(isChristinaWorkerNoticeEvent);
		const ticket = current && needsTicket ? wakeupTicket(current, { issuedAt, notices: live }, passive) : undefined;
		const notices = !passive && ticket && current && !ctx.isIdle() ? correlated(current, live) : [];
		pi.sendMessage(
			ticket ? { ...message, details: ticket } : message,
			passive ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
		);
		if (ticket && current && notices.length) {
			const steers = fleetSteers.get(current) ?? new SteerReceipts<WakeupSteer>();
			steers.track(ticket, { issuedAt, notices });
			fleetSteers.set(current, steers);
			approvalProjection.track(current, ctx.sessionManager, notices);
		}
	};

	const scheduleFlushHeldNotices = (retryDelay?: number) => {
		if (!heldNotices.length || compactionInFlight || treeNavInFlight) return;
		const now = Date.now();
		// Urgent events can advance the timer without moving the existing normal deadline.
		const urgent = heldNotices.some(notice => !isNormalNotice(notice));
		const due = retryDelay === undefined ? (urgent ? now : normalNoticeDeadline ?? now) : now + retryDelay;
		if (flushTimer && scheduledFlushAt <= due) return;
		if (flushTimer) clearTimeout(flushTimer);
		scheduledFlushAt = due;
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			if (!activeInSession || compactionInFlight || treeNavInFlight) return;
			// An SDK host can repoint the same manager before the next bind.
			if (!currentCtx || !ownsContext(currentCtx)) return;
			const includeNormal = normalNoticeDeadline === undefined || Date.now() >= normalNoticeDeadline;
			const batch = heldNotices.splice(0).filter(notice => {
				if (includeNormal || !isNormalNotice(notice)) return true;
				heldNotices.push(notice);
				return false;
			});
			if (!batch.length) { scheduleFlushHeldNotices(); return; }
			if (includeNormal) normalNoticeDeadline = undefined;
			let unsent = batch;
			try {
				const current = fleet;
				const review = current && wakeupReview(current);
				const live = review ? batch.filter(review.live) : batch;
				if (review?.unavailable) {
					heldNotices.unshift(...batch);
					scheduleFlushHeldNotices(1_000);
					return;
				}
				if (!live.length) { scheduleFlushHeldNotices(); return; }
				const passive = hasPendingCompaction(currentCtx);
				const activeNotices: ChristinaNoticeEvent[] = [];
				const passiveNotices: ChristinaNoticeEvent[] = [];
				for (const notice of live) {
					const id = current?.reportEventId(notice);
					const mode = id && notice.eventType !== "roster_ready"
						? current?.reportDelivery?.admit(notice.workerId, id, passive)
						: passive ? "passive" : "active";
					if (mode === "active") activeNotices.push(notice);
					if (mode === "passive") passiveNotices.push(notice);
				}
				// A previously passive receipt may retry beside fresh active
				// notices. Never promote it or suppress its unrelated peers.
				if (passiveNotices.length) {
					dispatchWakeup(current, currentCtx, passiveNotices, true);
					unsent = activeNotices;
				}
				if (activeNotices.length) dispatchWakeup(current, currentCtx, activeNotices, false);
			} catch {
				heldNotices.unshift(...unsent);
				scheduleFlushHeldNotices(1_000);
				return;
			}
			scheduleFlushHeldNotices();
		}, Math.max(0, due - now));
		flushTimer.unref?.();
	};

	const sendWakeup = (notice: ChristinaNoticeEvent) => {
		if (!activeInSession) return;
		heldNotices.push(notice);
		if (isNormalNotice(notice)) normalNoticeDeadline ??= Date.now() + 100;
		scheduleFlushHeldNotices();
	};

	const sendPassiveReminder = (reason: string) => {
		if (!activeInSession || !currentConfig?.remindPrompt || !currentCtx || !ownsContext(currentCtx)) return;
		try {
			pi.sendMessage(
				{
					customType: REMIND_TYPE,
					display: false,
					content: buildPeriodicReminderMessage(
						currentConfig.remindPrompt,
						reason,
						new Date().toISOString(),
					),
				},
				{ triggerTurn: false },
			);
		} catch {
			// Ignore if session context is shutting down.
		}
	};

	const checkReminderMilestones = (ctx: ExtensionContext) => {
		if (!activeInSession || !currentConfig?.remindPrompt || milestones.length === 0) return;
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null || !usage.contextWindow || usage.contextWindow <= 0) return;

		// Pi already resolved trust and merged project settings. Use its model override resolver.
		const settings = SettingsManager.inMemory({ compaction: pi.getSettings().compaction });
		const reserveTokens = settings.getCompactionReserveTokens(ctx.model);
		const effectiveWindow = Math.max(1, usage.contextWindow - reserveTokens);
		const percent = Math.floor((usage.tokens / effectiveWindow) * 100);

		let highestReached: number | undefined;
		for (const milestone of milestones) {
			if (percent >= milestone && !firedMilestones.has(milestone)) {
				highestReached = milestone;
			}
		}
		if (highestReached === undefined) return;

		for (const milestone of milestones) {
			if (milestone <= highestReached) firedMilestones.add(milestone);
		}
		sendPassiveReminder(
			`Foreground context usage reached ~${highestReached}% of the effective compaction window (${usage.tokens.toLocaleString("en-US")} / ${effectiveWindow.toLocaleString("en-US")} tokens)`,
		);
	};

	let sessionStartSeq = 0;

	const clearPendingUiAndTimers = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		approvalProjection.clear(true);
		heldNotices.length = 0;
		normalNoticeDeadline = undefined;
	};

	const ownsContext = (ctx: ExtensionContext): boolean => {
		const claimed = owner;
		if (!claimed || claimed.runtime !== runtime || getSharedLifecycle().owner !== claimed) return false;
		try {
			const manager = ctx.sessionManager;
			return ctx.hasUI && ctx.mode === "tui" && matchesForeground(claimed, manager);
		} catch {
			return false; // A retired Pi runner invalidates its context getters.
		}
	};

	const sessionFleet = (ctx: ExtensionContext): FleetSession => {
		if (!activeInSession || !fleet || !ownsContext(ctx)) {
			throw new Error("Christina roster is not active in this session.");
		}
		return fleet;
	};
	const christinaHost: ChristinaToolsHost = {
		isActive: () => activeInSession,
		useWorker: (ctx, id, operation, proof) => sessionFleet(ctx).roster.useWorker(id, operation, proof),
		recover: (ctx, id, action, signal) => sessionFleet(ctx).roster.recover(id, action, signal),
		getRow: (ctx, id) => sessionFleet(ctx).roster.row(id),
		getWorkerName: (ctx, id) => sessionFleet(ctx).roster.nameOf(id),
		manage: (ctx, action, id, signal, launchOverrides, name) => {
			const { roster } = sessionFleet(ctx);
			return action === "create"
				? roster.manage(action, undefined, signal, launchOverrides, normalizeWorkerName(name))
				: roster.manage(action, id, signal);
		},
		getLaunchOptions: () => ({
			models: currentConfig?.models ?? [],
			thinkings: currentConfig?.thinkings ?? [],
		}),
		listUnreadPage: (ctx, id, options) => sessionFleet(ctx).listUnreadPage(id, options),
		consumeUnread: (ctx, id, ids) => sessionFleet(ctx).consumeUnread(id, ids),
		getOutput: (ctx, id, outputId) => sessionFleet(ctx).getOutput(id, outputId),
		getLatestOutput: (ctx, id) => sessionFleet(ctx).getLatestOutput(id),
		listScope: (ctx) => sessionFleet(ctx).key,
	};
	const christinaTools = registerChristinaTools(pi, christinaHost);
	const { approvalDeliveries } = christinaTools;
	// Resolve the live owner at each read, not the context that registered the tools.
	approvalDeliveries.bindSession(() =>
		activeInSession && currentCtx && ownsContext(currentCtx) ? currentCtx.sessionManager : undefined);

	// Registering an exposure change refreshes the tool loadout. Pi can reactivate
	// disabled tools from --tools during that refresh. Prune only unintended
	// revivals, and preserve pending names only if Pi restored a branch loadout.
	const setExposurePreservingNonChristinaTools = (next: "hidden" | "direct") => {
		const beforeNonChristina = new Set(pi.getActiveTools().filter((name) => !CHRISTINA_TOOL_NAMES.has(name)));
		christinaTools.setExposure(next);
		const after = pi.getActiveTools();
		const revivedNonChristina = after.some((name) => !CHRISTINA_TOOL_NAMES.has(name) && !beforeNonChristina.has(name));
		if (revivedNonChristina) {
			if (transcriptLoadoutRestored) {
				const activeOrRevivedNonChristina = new Set(
					after.filter((name) => !CHRISTINA_TOOL_NAMES.has(name)),
				);
				for (const pending of findPendingBranchTools(currentCtx, pi, activeOrRevivedNonChristina)) {
					preservedPendingTools.add(pending);
				}
			}
			pi.setActiveTools(after.filter((name) => CHRISTINA_TOOL_NAMES.has(name) || beforeNonChristina.has(name)));
		}
	};

	const reconcilePreservedPendingTools = () => {
		if (preservedPendingTools.size === 0) {
			transcriptLoadoutRestored = false;
			return;
		}
		const active = pi.getActiveTools();
		const activeSet = new Set(active);
		const candidates = [...preservedPendingTools].filter((name) => !activeSet.has(name));
		// Pi expires pending tool names at run start; expire our retained copy too.
		preservedPendingTools.clear();
		transcriptLoadoutRestored = false;
		if (currentStateKey) {
			getSharedLifecycle().preservedPendingToolsBySession.delete(currentStateKey);
		}
		if (candidates.length > 0) {
			// Additive-only activation: Pi activates candidates that are now
			// registered, non-hidden, and allowed, while ignoring still-hidden
			// or disallowed names without clearing any active tools.
			pi.setActiveTools([...active, ...candidates]);
		}
	};

	const hideChristinaTools = () => {
		setExposurePreservingNonChristinaTools("hidden");
		const active = pi.getActiveTools();
		const filtered = active.filter((name) => !CHRISTINA_TOOL_NAMES.has(name));
		if (filtered.length !== active.length) {
			pi.setActiveTools(filtered);
		}
	};

	const enableChristinaTools = (): string[] => {
		setExposurePreservingNonChristinaTools("direct");
		const active = pi.getActiveTools();
		const missing = [...CHRISTINA_TOOL_NAMES].filter((name) => !active.includes(name));
		if (missing.length) pi.setActiveTools([...active, ...missing]);
		const effective = new Set(pi.getActiveTools());
		return [...CHRISTINA_TOOL_NAMES].filter(name => !effective.has(name));
	};

	const requireChristinaTools = () => {
		const blocked = enableChristinaTools();
		if (blocked.length) throw new Error(`Required christina tools are excluded (${blocked.join(", ")}).`);
	};

	const syncChristinaToolVisibility = () => {
		if (activeInSession) enableChristinaTools();
		else hideChristinaTools();
	};

	const tryAppendSessionState = (enabled: boolean, notifyOnError: boolean): boolean => {
		const ctx = currentCtx;
		if (!ctx || !ownsContext(ctx)) return false;
		const shared = getSharedLifecycle();
		try {
			pi.appendEntry(SESSION_STATE_ENTRY, { enabled } satisfies SessionChristinaStateEntry);
			if (currentStateKey) shared.sessionStateFallback.delete(currentStateKey);
			return true;
		} catch (error) {
			// Keep the live toggle across reload; Pi rolls back the failed append.
			if (currentStateKey) shared.sessionStateFallback.set(currentStateKey, { enabled });
			if (notifyOnError) {
				ctx.ui.notify(
					t("christina.panel.saveFailed", {
						error: error instanceof Error ? error.message : String(error),
					}),
					"error",
				);
			}
			return false;
		}
	};

	const disposeBorderBadge = () => {
		const closePanel = closeActivePanel;
		const badge = borderBadge;
		closeActivePanel = undefined;
		borderBadge = undefined;
		mountedUi = undefined;
		try { closePanel?.(); }
		finally { badge?.dispose(); }
	};

	const attachForegroundUi = (ctx: ExtensionContext) => {
		if (mountedUi?.matches(ctx)) return;
		const ui = ctx.ui;
		try { disposeBorderBadge(); }
		catch { /* The old host may already have disposed its UI. */ }
		// The breathing badge repaints ten times a second. Compare the live
		// runner and raw file here, reserving filesystem identity checks for input.
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const file = manager.getSessionFile?.();
		const mount = {
			ui,
			matches: (live: ExtensionContext) => live.ui === ui && live.sessionManager === manager &&
				manager.getSessionId() === sessionId && manager.getSessionFile?.() === file,
		};
		const canToggle = (verifyArchive = false): boolean => {
			if (mountedUi !== mount || owner !== getSharedLifecycle().owner) return false;
			const live = currentCtx ?? deferredStart?.ctx;
			try {
				if (!live?.hasUI || live.mode !== "tui" || !mount.matches(live)) return false;
				if (!verifyArchive) return true;
				return currentCtx ? ownsContext(currentCtx) : foregroundStorageKey(manager) === deferredStart?.key;
			} catch {
				return false; // The SDK may have invalidated the runner between paints.
			}
		};

		// Pin the UI facade: the SDK's ctx.ui getter follows later bindings.
		borderBadge = createChristinaBorderBadge({ ui, hasUI: true, mode: "tui" } as ExtensionContext, {
			isActive: () => activeInSession,
			isPanelOpen: () => panelOpen,
			readRoster: () => fleet?.roster.rows() ?? [],
			getPanel: () => panelRoot,
			canToggle,
			togglePanel() {
				if (!canToggle(true)) return false;
				if (panelOpen) {
					closeActivePanel?.();
					return !panelOpen;
				}
				if (deferredStart) {
					// Claim and UI attachment precede the first await. Never schedule
					// an eventual popup over another dialog while startup completes.
					void beginForegroundSession(deferredStart.ctx, deferredStart.reload).catch(error => {
						if (mountedUi?.ui === ui) ui.notify(String(error), "error");
					});
					if (!canToggle(true)) return false;
				}
				if (!currentCtx) return false;
				void openChristinaModePanel(currentCtx);
				// Pi invokes the factory synchronously but mounts on a microtask.
				// A rejected or delayed factory did not accept this key.
				if (panelRoot) return true;
				closeActivePanel?.();
				return false;
			},
			onUnmount() {
				if (mountedUi !== mount) return;
				mountedUi = undefined;
				borderBadge = undefined;
				closeActivePanel?.();
			},
		});
		mountedUi = mount;
	};

	const activateSessionChristina = async (
		ctx: ExtensionContext,
		expectedSessionSeq: number,
		expectedToggleSeq: number,
		persistEntry: boolean,
	): Promise<boolean> => {
		const claimed = owner;
		if (!claimed || !ownsContext(ctx)) return false;
		const shared = getSharedLifecycle();
		const stillCurrent = () => owner === claimed && ownsContext(ctx) &&
			expectedSessionSeq === sessionStartSeq && expectedToggleSeq === toggleSeq;
		if (!stillCurrent()) return false;
		const carriedActivation = claimed.activation;
		const activation: NonNullable<ForegroundOwner["activation"]> = { persistEntry: persistEntry || Boolean(carriedActivation?.persistEntry) };
		claimed.activation = activation;
		let retained = shared.fleet;
		let current: FleetSession | undefined;
		let handoff: ParkedFleet | undefined;
		let stopTimedOut = false;

		try {
			const sessionId = claimed.sessionId;
			const sessionFile = ctx.sessionManager.getSessionFile();
			const ephemeral = !sessionFile;
			const storageKey = claimed.storageKey!;
			activation.key = storageKey;
			const legacyWindowsKey = !ephemeral ? buildLegacyWindowsWorkerSessionKey(sessionId, sessionFile) : undefined;
			const stopKeys = relatedStorageKeys(storageKey, sessionFile, legacyWindowsKey);
			const departing = departingHandoffs(claimed, stopKeys);
			handoff = pendingFleetHandoff(storageKey, claimed);
			if (retained && retained.key !== storageKey) {
				retained = undefined;
				throw new Error("Another christina roster is still active.");
			}

			// Respect Pi's allow/exclude-tools policy before creating or binding any fleet.
			const blockedChristinaTools = enableChristinaTools();
			if (blockedChristinaTools.length) {
				if (retained) void parkFleet(retained, claimed);
				if (!retained && !handoff && !carriedActivation) claimed.activation = undefined;
				hideChristinaTools();
				borderBadge?.sync();
				ctx.ui.notify(
					`Christina Mode stayed inactive because required tools are excluded (${blockedChristinaTools.join(", ")}).`,
					"warning",
				);
				return false;
			}

			const config = loadChristinaConfig();
			const liveContext = () => currentCtx ?? ctx;
			const verifyApiKeyForProvider = (provider: string, apiKey: string) =>
				verifyForegroundApiKey(liveContext().modelRegistry, provider, apiKey);
			const binding = {
				approvalRequired,
				make: (id: string, hooks: ChristinaWorkerHooks, launchOverrides?: WorkerLaunchOverrides) => {
					const live = liveContext();
					const launch = sampleForegroundLaunch(live, pi);
					return Object.assign(new ChristinaWorkerManager(
						sessionId, storageKey, live.cwd, LAUNCH_CWD, config, launch.model,
						launch.thinking, live.isProjectTrusted(), ephemeral, hooks, launch.provider,
						launch.modelId, launch.catalog, verifyApiKeyForProvider, legacyWindowsKey, sessionFile, id,
						launchOverrides,
					), { [TREE_INSTANCE_PROTOCOL]: true });
				},
				refresh: (manager: ChristinaWorkerManager) => refreshFleetWorker(
					manager, config, sampleForegroundLaunch(liveContext(), pi).catalog, liveContext().isProjectTrusted(), verifyApiKeyForProvider,
				),
				askBridge: () => {
					const context = liveContext();
					return activeInSession && ownsContext(context) && pi.events ? getAskBridge(pi, context) : undefined;
				},
				radiusPayg: () => notifyRadiusPayg(liveContext()),
				wake: sendWakeup,
				holdsWake: (id: string) => heldNotices.some(notice => current?.reportEventId(notice) === id),
				reportUnreadError: (message: string) => liveContext().ui.notify(message, "error"),
				changed: () => borderBadge?.sync(),
			};
			const stopped = pendingForegroundStop(claimed, stopKeys);
			if (stopped) {
				const released = await waitForForegroundStop(stopped);
				if (!stillCurrent()) return false;
				if (!released) {
					stopTimedOut = true;
					throw new Error("The previous Christina roster is still stopping; reopen the Christina Mode panel to retry, or reload again.");
				}
				// Pi may have changed the tool loadout while the old store was stopping.
				requireChristinaTools();
			}
			current = retained ? adoptRetainedFleet(retained) : FleetSession.open(storageKey, ephemeral, LAUNCH_CWD, {
				cwd: ctx.cwd,
				mainSessionFile: sessionFile,
				legacyWindowsKey,
				onNameConflict: (name, id) => ctx.ui.notify(
					t("christina.roster.importNameConflict", { name, id }), "warning",
				),
			}, binding);
			fleet = shared.fleet = current;
			const replay: Array<{ parked: ParkedFleet; notices: ChristinaNoticeEvent[] }> = [];
			for (const parked of departing) {
				const notices = mapParkedNotices(current, parked);
				if (!notices) continue; // An unproven alias stays parked for a later import.
				replay.push({ parked, notices });
			}
			if (ephemeral) {
				shared.activeEphemeralKey = storageKey;
				shared.preservedEphemeralKeys.delete(storageKey);
			}
			attachGlobalSignalHandlers();
			if (config.warning) ctx.ui.notify(config.warning, "warning");
			// Fresh and retained rosters must use the same config snapshot as the prompt.
			current.roster.setLiveWorkerLimit(config.maxLiveWorkers);
			current.bind(binding);
			// A retained fleet keeps its original writers. A newly opened fleet
			// only loads saved slots, including when reopening a parked archive.
			if (!stillCurrent() || fleet !== current) return false;
			const { roster } = current;
			const liveWorkers = roster.liveIds();
			const named = liveWorkers.flatMap(workerId => {
				const name = roster.nameOf(workerId);
				return name === undefined ? [] : [{ workerId, name }];
			});
			const resumeNotice = buildRosterReadyEvent(liveWorkers, undefined, named.length ? named : undefined);
			// Recheck the tool policy before committing the binding.
			requireChristinaTools();
			if (activation.persistEntry) tryAppendSessionState(true, true);
			if (!stillCurrent() || fleet !== current) return false;

			currentConfig = config;
			milestones = buildReminderMilestones(config.remindIntervalPercent);
			firedMilestones.clear();
			pendingResumeNotice = resumeNotice;
			activeInSession = true;
			claimed.activation = undefined;
			current.commitBinding();
			const cli = reviewedReportRuntime && inspectPiRuntime().activeCli;
			if (cli && cli.kind === "node-dist" && ReportDelivery.supported(claimed.sessionManager)) {
				prepareFleetReports();
				current.startReportRecovery(claimed.sessionManager, () => {
					const live = claimed.context;
					return !!live && live.isIdle() && !live.hasPendingMessages();
				});
				ReportDelivery.bindSession(current.reportDelivery!, ctx, cli.file);
			}
			for (const { parked, notices } of replay) {
				if (parked.key !== current.key && parked.notices.length > 0) {
					// A cross-key buffer was not durable in this destination store.
					// Reusing the batch ID makes partial persistence and retries idempotent.
					try {
						const imported = current.importNoticesFrom(
							parked.key, parked.notices, parked.noticeBatchId ??= randomUUID(),
						);
						parked.noticeBatchId = imported.batchId;
						if (imported.entries.some(({ status }) => status === "pending" || status === "unmapped")) continue;
					} catch { continue; }
				}
				for (const notice of notices) sendWakeup(notice);
				forgetHandoff(parked);
			}
		} catch (error) {
			if (!stillCurrent()) return false;
			const failed = current ?? retained;
			const keepIntent = Boolean(stopTimedOut || retained || handoff || current);
			claimed.activation = keepIntent ? activation : carriedActivation;
			if (failed && shared.fleet === failed) {
				fleet = undefined;
				if (keepIntent) void parkFleet(failed, claimed);
				else void retireFleet(failed, false).disposal;
			}
			activeInSession = false;
			currentConfig = undefined;
			milestones = [];
			hideChristinaTools();
			borderBadge?.sync();
			ctx.ui.notify(
				`Failed to activate Christina Mode: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
		borderBadge?.sync();
		return true;
	};

	const openChristinaModePanel = async (ctx: ExtensionContext): Promise<void> => {
		const ui = ctx.ui;
		const openToken = ++panelOpenSeq;
		activePanelToken = openToken;
		panelOpen = true;
		const panelSessionSeq = sessionStartSeq;
		const panelIsCurrent = () => activePanelToken === openToken && panelOpen &&
			panelSessionSeq === sessionStartSeq && mountedUi?.ui === ui && ownsContext(ctx) && ctx.ui === ui;
		borderBadge?.sync();
		let defaultEnabled = loadChristinaPreferences().defaultEnabled;
		let panelTui: { requestRender(): void } | undefined;

		const buildPanel = (
			inputHost: TUI,
			theme: Pick<ExtensionContext["ui"]["theme"], "fg" | "bold">,
			close: () => void,
			matches?: ChristinaModePanelOptions["matches"],
			getKeys?: ChristinaModePanelOptions["getKeys"],
		) =>
			new ChristinaModePanel({
				theme,
				rows: () => inputHost.terminal.rows,
				maxHeight: () => overlayOptions.maxHeight,
				matches,
				getKeys,
				getInputHost: () => inputHost,
				getSessionEnabled: () => activeInSession,
				getDefaultEnabled: () => defaultEnabled,
				readRoster: () => fleet?.roster.rows() ?? [],
				isBusy: () => sessionStarting || sessionToggleInFlight,
				onToggleSession: (next) => {
					// Christina mode is a one-way latch per session: once active, it stays
					// locked on to protect prompt cache stability and context continuity.
					const liveCtx = currentCtx;
					if (!panelIsCurrent() || !liveCtx || sessionStarting || sessionToggleInFlight || !next || activeInSession) return;
					const expectedSessionSeq = sessionStartSeq;
					const expectedToggleSeq = ++toggleSeq;
					sessionToggleInFlight = true;
					panelTui?.requestRender();
					const toggleIsCurrent = () => expectedSessionSeq === sessionStartSeq &&
						expectedToggleSeq === toggleSeq && ownsContext(liveCtx);
					void activateSessionChristina(liveCtx, expectedSessionSeq, expectedToggleSeq, true)
						.catch((error) => {
							if (toggleIsCurrent()) liveCtx.ui.notify(
								`Failed to enable Christina Mode: ${error instanceof Error ? error.message : String(error)}`,
								"error",
							);
						})
						.finally(() => {
							if (!toggleIsCurrent()) return;
							sessionToggleInFlight = false;
							borderBadge?.sync();
							panelTui?.requestRender();
						});
				},
				onToggleDefault: (next) => {
					if (!panelIsCurrent()) return;
					try {
						saveChristinaPreferences({ defaultEnabled: next });
						defaultEnabled = next;
					} catch (error) {
						currentCtx?.ui.notify(
							t("christina.panel.saveFailed", {
								error: error instanceof Error ? error.message : String(error),
							}),
							"error",
						);
					}
					panelTui?.requestRender();
				},
				close,
			});

		let overlayOptions: ReturnType<typeof centeredPopup>;

		// Pi's overlay done() closes its own handle, even with another panel above it.
		let visit: PopupVisit | undefined;
		let panelDone: (() => void) | undefined;
		let panelClosed = false;
		const cleanupPanelState = () => {
			visit?.release();
			visit = undefined;
			if (activePanelToken !== openToken || !panelOpen) return;
			panelRoot = undefined;
			if (closeActivePanel === closePanel) closeActivePanel = undefined;
			panelDone = undefined;
			panelOpen = false;
			const tuiToRender = panelTui;
			panelTui = undefined;
			borderBadge?.sync();
			tuiToRender?.requestRender();
		};
		const closePanel = () => {
			if (panelClosed) return;
			panelClosed = true;
			const done = panelDone;
			panelDone = undefined;
			cleanupPanelState();
			done?.();
		};
		closeActivePanel = closePanel;
		try {
			await ui.custom<void>(
				(hostTui, theme, keys, done) => {
					overlayOptions = centeredPopup(hostTui, 68, 80, 0);
					const panel = buildPanel(
						hostTui,
						theme,
						closePanel,
						(data, action) => keys.matches(data, action),
						(action) => keys.getKeys(action),
					);
					// Claim before Pi's asynchronous mount, not after the first paint.
					// Calling done now also cancels a mount superseded in this turn.
					if (!panelIsCurrent() || !canUsePopup(hostTui)) {
						done();
						return panel;
					}
					panelTui = hostTui;
					panelDone = done;
					visit = claimPopup(hostTui, panel, closePanel);
					panelRoot = panel;
					// A capturing dialog can still appear before Pi mounts this overlay.
					const valid = popupPress(hostTui);
					queueMicrotask(() => {
						if (!panelIsCurrent() || !valid()) closePanel();
					});
					return panel;
				},
				{
					overlay: true,
					overlayOptions: () => overlayOptions,
				},
			);
		} catch (error) {
			if (mountedUi?.ui === ui) ui.notify(
				`Failed to open Christina Mode panel: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		} finally {
			cleanupPanelState();
		}
	};

	const startForegroundSession = async (ctx: ExtensionContext, claimed: ForegroundOwner, isReloadStart: boolean, seq: number) => {
		const shared = getSharedLifecycle();
		recoverEphemeralRosterCleanup(LAUNCH_CWD);
		if (seq !== sessionStartSeq || !ownsContext(ctx)) return;
		clearPendingUiAndTimers();

		const incomingKey = claimed.storageKey!;
		currentCtx = ctx;
		currentStateKey = incomingKey;
		activeInSession = false;
		currentConfig = undefined;
		milestones = [];
		firedMilestones.clear();
		compactionInFlight = false;
		treeNavInFlight = false;
		pendingResumeNotice = undefined;
		promptHookActiveForRun = false;
		sessionToggleInFlight = false;
		preservedPendingTools.clear();
		if (isReloadStart || pendingFleetHandoff(incomingKey, claimed)) {
			const carried = shared.preservedPendingToolsBySession.get(incomingKey);
			if (carried && carried.size > 0) {
				for (const name of carried) preservedPendingTools.add(name);
				transcriptLoadoutRestored = true;
			} else {
				transcriptLoadoutRestored = false;
			}
		} else {
			transcriptLoadoutRestored = false;
		}
		if (shared.fleet && shared.fleet.key !== incomingKey) {
			void retireFleet(shared.fleet, false).disposal;
		}
		purgePreservedEphemeralKeys(shared.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
		attachForegroundUi(ctx);

		const sessionLookup = readSessionChristinaState(ctx, incomingKey);
		const defaultEnabled = loadChristinaPreferences().defaultEnabled;
		const shouldEnable = Boolean(claimed.activation) || resolveInitialChristinaEnabled(sessionLookup.value, defaultEnabled);

		if (!shouldEnable) {
			if (shared.fleet) {
				await waitForForegroundStop(retireFleet(shared.fleet, false).disposal);
				if (seq !== sessionStartSeq || !ownsContext(ctx)) return;
			}
			// Record the session's initial inherited state (or retry a previously
			// failed save once storage recovers) so changing the long-term default
			// later and running `/reload` never alters this open session.
			if (sessionLookup.needsPersistence) {
				tryAppendSessionState(false, true);
			}
			hideChristinaTools();
			borderBadge?.sync();
			return;
		}

		const tSeq = ++toggleSeq;
		const activated = await activateSessionChristina(ctx, seq, tSeq, sessionLookup.needsPersistence);
		// Only record default-off when the session had NO explicit state yet;
		// preserve an explicit `enabled: true` fallback across temporary startup failures.
		if (!activated && !claimed.activation && sessionLookup.value === undefined && sessionLookup.needsPersistence &&
			seq === sessionStartSeq && tSeq === toggleSeq && ownsContext(ctx)) {
			tryAppendSessionState(false, true);
		}
	};

	const clearDeferredStart = () => {
		if (!deferredStart) return;
		deferredStart = undefined;
		if (owner) return;
		try { disposeBorderBadge(); }
		catch { /* A deferred SDK runner may already have lost its UI. */ }
	};

	const deferForegroundStart = (ctx: ExtensionContext, key: string, reload: boolean) => {
		const manager = ctx.sessionManager;
		deferredStart = { ctx, manager, key, reload };
		// The retry entry belongs to this TUI, not the outgoing owner's
		// reload watch. It must stay inert until the slot is actually free.
		attachForegroundUi(ctx);
	};

	const beginForegroundSession = async (ctx: ExtensionContext, isReload: boolean) => {
		const manager = ctx.sessionManager;
		const tui = ctx.hasUI && ctx.mode === "tui";
		if (paused && !matchesForeground(paused.owner, manager)) finishPausedForeground();
		const previous = owner;
		if (previous?.runtime === runtime && !matchesForeground(previous, manager)) {
			// SDK can reuse one SessionManager (and the same ID) for a different file.
			void stopForegroundSession(previous, "exit");
		}
		if (!tui) {
			clearDeferredStart();
			watchAtLoad?.identify(runtime, false);
			const stopping = owner?.runtime === runtime && matchesForeground(owner, manager)
				? stopForegroundSession(owner, "pause", ctx) : undefined;
			if (!owner) {
				// A fresh print runner after /reload inherits cleanup responsibility,
				// but must not claim the TUI slot or reopen the archive.
				const parked = paused ? undefined : parkedForeground(manager);
				if (parked) paused = { owner: parked, cancel: watchPausedForeground(parked, ctx, finishPausedForeground) };
				hideChristinaTools();
			}
			await stopping;
			return;
		}
		const waitingForWatch = Boolean(getSharedLifecycle().owner?.reloadWatch);
		const claimed = identify(ctx, isReload);
		if (!claimed) {
			if (!owner) {
				hideChristinaTools();
				if (waitingForWatch) deferForegroundStart(ctx, foregroundStorageKey(manager), isReload);
				else clearDeferredStart();
			}
			return;
		}
		const resumed = paused?.owner;
		paused?.cancel();
		paused = undefined;
		deferredStart = undefined;
		const duplicate = owner === claimed;
		owner = claimed;
		claimed.onInvalidated = reason => { void stopForegroundSession(claimed, reason, claimed.context); };
		const seq = duplicate ? sessionStartSeq : ++sessionStartSeq;
		try {
			if (duplicate) {
				approvalDeliveries.discard();
				// setUIContext replaces the facade even on a repeated SDK bind.
				// Do not supersede an activation or touch the running RPC writers.
				currentCtx = ctx;
				attachForegroundUi(ctx);
				borderBadge?.sync();
				// The previous timer may have fired while this manager pointed at another file.
				if (activeInSession && ownsContext(ctx)) scheduleFlushHeldNotices();
				return;
			}
			sessionStarting = true;
			claimed.activation ??= resumed?.activation;
			await startForegroundSession(ctx, claimed, isReload || Boolean(resumed), seq);
			if (seq === sessionStartSeq && ownsContext(ctx)) borderBadge?.sync();
		} catch (error) {
			if (seq === sessionStartSeq && owner === claimed) {
				// Roll back ownership even if initialization failed before a fleet
				// was bound. A later SDK bind or explicit panel request may retry.
				void stopForegroundSession(claimed, "pause", ctx);
				try { deferForegroundStart(ctx, claimed.storageKey!, isReload); }
				catch { /* The failed initialization may itself be a rejected UI mount. */ }
				try { hideChristinaTools(); } catch { /* Keep the initialization error. */ }
			}
			throw error;
		} finally {
			if (!duplicate && seq === sessionStartSeq) sessionStarting = false;
		}
	};
	pi.on("session_start", (event, ctx) => beginForegroundSession(ctx, event.reason === "reload"));

	pi.on("turn_start", (event, ctx) => {
		if (!ownsContext(ctx)) return;
		approvalDeliveries.start(event.turnIndex);
		approvalProjection.startTurn(event.turnIndex);
		if (fleet) fleetSteers.get(fleet)?.startTurn();
	});

	pi.on("message_start", ({ message }, ctx) => {
		if (!fleet || (message.role !== "user" && message.role !== "custom") || !ownsContext(ctx)) return;
		const steers = fleetSteers.get(fleet);
		if (message.role === "user") return steers?.observeStart(message);
		steers?.observeStart(message, message.customType === NOTICE_TYPE ? message.details : undefined);
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (!fleet) return;
		if (message.role === "custom" && message.customType === NOTICE_TYPE &&
			message.details && typeof message.details === "object" && ownsContext(ctx)) {
			const content = finalizeWakeup(fleet, message.details, message);
			if (content !== undefined) return { message: { ...message, content } };
		}
		if (message.role !== "assistant" || !ownsContext(ctx)) return;
		approvalProjection.messageEnd(message);
		const steers = fleetSteers.get(fleet);
		const delivery = deliveries.get(fleet);
		if (!steers?.size && !delivery?.projected) return;
		steers?.finishProjection(message.stopReason);
		if (delivery?.projected) {
			if (message.stopReason !== "error" && message.stopReason !== "aborted") {
				delivery.unverified.splice(0, delivery.projected);
			}
			delivery.projected = 0;
		}
	});

	pi.on("context", (event, ctx) => {
		if (!activeInSession || !ownsContext(ctx)) {
			// If a session previously recorded christina-mode reminders/notices and is later
			// opened without active christina mode (e.g. headless print/RPC or disabled),
			// strip stale christina directives so they do not misdirect the agent.
			const filtered = event.messages.filter((msg) => {
				const rec = msg as unknown as { role?: unknown; customType?: unknown };
				return !(rec.role === "custom" && (rec.customType === REMIND_TYPE || rec.customType === NOTICE_TYPE));
			});
			if (filtered.length !== event.messages.length) {
				return { messages: filtered };
			}
			return;
		}
		// Strip any legacy inline `<christina-mode-wakeup-policy>` blocks persisted by
		// older revisions before optionally appending the current request-only policy.
		let changed = false;
		const cleaned = event.messages.map((msg) => {
			const rec = msg as unknown as { role?: unknown; customType?: unknown; content?: unknown };
			if (rec.role !== "custom" || rec.customType !== NOTICE_TYPE || typeof rec.content !== "string") {
				return msg;
			}
			if (!LEGACY_WAKE_POLICY_RE.test(rec.content)) return msg;
			changed = true;
			return { ...msg, content: rec.content.replace(LEGACY_WAKE_POLICY_RE, "") } as typeof msg;
		});
		// Request-only projection: no new wakeup, transcript entry or unread record.
		if (fleet && (approvalProjection.ready || fleetSteers.get(fleet)?.size || deliveries.get(fleet)?.unverified.length)) {
			for (const content of projectMissingWakeups(fleet, ctx.sessionManager, approvalProjection)) {
				cleaned.push({ role: "custom", customType: NOTICE_TYPE, content, display: false, timestamp: Date.now() });
				changed = true;
			}
		}
		const baseMessages = changed ? cleaned : event.messages;

		// If Christina was enabled mid-turn, the prompt hook has already run. Add
		// the policy to the request without changing the persisted transcript.
		if (!promptHookActiveForRun && currentConfig?.christinaPrompt) {
			return {
				messages: [
					...baseMessages,
					{
						role: "custom",
						customType: NOTICE_TYPE,
						content: `<christina-mode-wakeup-policy>\n${currentConfig.christinaPrompt}\n</christina-mode-wakeup-policy>`,
						display: false,
						timestamp: Date.now(),
					} as typeof event.messages[number],
				],
			};
		}
		if (changed) {
			return { messages: baseMessages };
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!ownsContext(ctx)) return;
		reconcilePreservedPendingTools();
		if (!activeInSession || !currentConfig?.christinaPrompt) {
			promptHookActiveForRun = false;
			return;
		}
		promptHookActiveForRun = true;
		const resumeNotice = pendingResumeNotice;
		pendingResumeNotice = undefined;
		// Christina Mode is a strongly directive role overlay, so it rides in the
		// `addendum` slot (appendSystemPrompt): Pi renders it right after the core
		// prompt and before AGENTS.md, skills, cwd and every extension section.
		// The slot is shared with the user's --append-system-prompt text, so only
		// concatenate, never assign. Pi hands each run a fresh copy of the base
		// options, so this never accumulates across turns.
		// Boundary: a whole-prompt override returned by any hook that runs before
		// this one (a third-party extension, for instance) would still freeze the
		// text and hide this block from the request; nothing here can prevent that.
		const options = event.systemPromptOptions;
		const existing = options.appendSystemPrompt ?? "";
		options.appendSystemPrompt = existing
			? `${existing}\n\n${currentConfig.christinaPrompt}`
			: currentConfig.christinaPrompt;
		if (resumeNotice) {
			return {
				message: {
					customType: NOTICE_TYPE,
					content: formatWakeupBatchJson([resumeNotice]),
					display: false,
				},
			};
		}
	});

	// Reset only at the logical run settlement boundary (`agent_settled`), NOT
	// on inner `agent_end`, because retries and continuations reuse the run
	// prompt sections without re-running `before_agent_start`.
	pi.on("agent_settled", () => {
		approvalProjection.clear();
		approvalDeliveries.discard();
		promptHookActiveForRun = false;
	});

	// Pi 1.11 bypasses tool_result for pre-execution rejections. Normalize
	// only execution failures actually delivered here; never infer validation
	// from an error string or alter the host's own argument checks.
	pi.on("tool_result", (event, ctx) => {
		if (!CHRISTINA_TOOL_NAMES.has(event.toolName) || !event.isError) return;
		if (
			event.content.length === 1 &&
			event.content[0]?.type === "text" &&
			isChristinaToolEnvelopeText(event.content[0].text)
		) {
			return;
		}
		const rawText = event.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		const rawWorkerId = (event.input as { workerId?: unknown } | undefined)?.workerId;
		const workerId = typeof rawWorkerId === "string" ? rawWorkerId.trim() || undefined : undefined;
		return {
			content: [{
				type: "text",
				text: formatToolErrorJson({
					tool: event.toolName as ChristinaToolName,
					workerId,
					name: workerId && fleet && ownsContext(ctx) ? fleet.roster.nameOf(workerId) : undefined,
					code: "tool_execution_error",
					message: rawText || `Tool ${event.toolName} failed.`,
				}),
			}],
			isError: true,
		};
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		if (!ownsContext(ctx)) return;
		checkReminderMilestones(ctx);
	});

	pi.on("turn_end", (event, ctx) => {
		if (!ownsContext(ctx)) return;
		approvalDeliveries.finish(event);
		approvalProjection.turnEnd(event, ctx.sessionManager);
		if (fleet) fleetSteers.get(fleet)?.observeQueue(event.context.pendingMessages);
		checkReminderMilestones(ctx);
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (fleet && ownsContext(ctx)) fleetSteers.get(fleet)?.observeQueue(event.context.pendingMessages);
	});

	pi.on("session_before_compact", (_event, ctx) => {
		if (!ownsContext(ctx)) return;
		compactionInFlight = true;
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
	});

	const finishCompaction = (ctx: ExtensionContext, event?: SessionCompactEvent) => {
		if (!ownsContext(ctx)) return;
		compactionInFlight = false;
		if (event) {
			approvalProjection.compacted(event, ctx.sessionManager);
			firedMilestones.clear();
			sendPassiveReminder("Foreground context compaction just completed");
		} else {
			approvalProjection.clear();
		}
		scheduleFlushHeldNotices();
	};

	pi.on("session_compact", (event, ctx) => finishCompaction(ctx, event));
	pi.on("session_compact_failed", (_event, ctx) => finishCompaction(ctx));

	pi.on("session_before_tree", (event, ctx) => {
		if (!ownsContext(ctx)) return;
		treeNavInFlight = true;
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		const release = () => {
			if (!treeNavInFlight) return;
			treeNavInFlight = false;
			if (treeNavSafetyTimer) {
				clearTimeout(treeNavSafetyTimer);
				treeNavSafetyTimer = undefined;
			}
			scheduleFlushHeldNotices();
		};
		const pollIdle = () => {
			treeNavSafetyTimer = undefined;
			if (!treeNavInFlight) return;
			if (currentCtx?.isIdle() === true) {
				release();
				return;
			}
			treeNavSafetyTimer = setTimeout(pollIdle, 2_000);
			treeNavSafetyTimer.unref?.();
		};
		event.signal?.addEventListener("abort", () => {
			if (!treeNavInFlight) return;
			if (treeNavSafetyTimer) clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = setTimeout(pollIdle, 100);
			treeNavSafetyTimer.unref?.();
		}, { once: true });
		treeNavSafetyTimer = setTimeout(pollIdle, 2_000);
		treeNavSafetyTimer.unref?.();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!ownsContext(ctx)) return;
		approvalDeliveries.discard();
		approvalProjection.clear(true);
		treeNavInFlight = false;
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		// Pi's `navigateTree()` calls `_restoreToolsFromTranscript()`, replacing
		// any prior branch's pending loadout with the newly selected branch.
		preservedPendingTools.clear();
		if (currentStateKey) {
			getSharedLifecycle().preservedPendingToolsBySession.delete(currentStateKey);
		}
		transcriptLoadoutRestored = true;
		// Re-align `christina_*` tools immediately with this session's current christina state.
		syncChristinaToolVisibility();
		scheduleFlushHeldNotices();
	});

	pi.on("input", () => {
		if (treeNavInFlight && currentCtx?.isIdle() === true) {
			treeNavInFlight = false;
			if (treeNavSafetyTimer) {
				clearTimeout(treeNavSafetyTimer);
				treeNavSafetyTimer = undefined;
			}
			scheduleFlushHeldNotices();
		}
	});

	function finishPausedForeground(): void {
		const departing = paused;
		paused = undefined;
		if (!departing) return;
		departing.cancel();
		forgetForegroundArchive(departing.owner);
	}

	function stopForegroundSession(claimed: ForegroundOwner, reason: "reload" | "pause" | "exit", pausedContext?: ExtensionContext): Promise<boolean> | undefined {
		if (owner !== claimed || getSharedLifecycle().owner !== claimed) return;
		deferredStart = undefined;
		const shared = getSharedLifecycle();
		const key = claimed.storageKey;
		if (reason !== "exit" && key && preservedPendingTools.size) {
			shared.preservedPendingToolsBySession.set(key, new Set(preservedPendingTools));
		}
		preservedPendingTools.clear();
		transcriptLoadoutRestored = false;
		approvalDeliveries.retire();
		const wasActive = activeInSession;
		activeInSession = false;
		sessionStarting = false;
		sessionToggleInFlight = false;
		++sessionStartSeq;
		++toggleSeq;
		const current = fleet ?? shared.fleet;
		fleet = undefined;
		if (current && reason !== "exit") {
			current.detach();
			current.hold(heldNotices);
		}
		clearPendingUiAndTimers();
		try { disposeBorderBadge(); }
		catch { /* A disposed SDK UI must not interfere with roster retirement. */ }
		owner = undefined;
		currentCtx = undefined;
		currentStateKey = undefined;
		if (reason === "reload") {
			suspendForeground(claimed);
			return;
		}
		let stopping: Promise<void> | undefined;
		try {
			if (reason === "pause") {
				if (wasActive) claimed.activation ??= { key, persistEntry: false };
				if (current) stopping = parkFleet(current, claimed);
				if (pausedContext) {
					paused?.cancel();
					paused = { owner: claimed, cancel: watchPausedForeground(claimed, pausedContext, finishPausedForeground) };
				}
			} else {
				if (current) stopping = retireFleet(current, false, false, claimed).disposal;
				forgetForegroundArchive(claimed);
			}
		} finally { releaseForeground(claimed); }
		return stopping ? waitForForegroundStop(stopping) : undefined;
	}

	pi.on("session_shutdown", async (event, ctx) => {
		if (deferredStart?.manager === ctx.sessionManager) clearDeferredStart();
		const claimed = owner;
		if (claimed?.runtime === runtime && claimed.sessionManager === ctx.sessionManager) {
			await stopForegroundSession(claimed, event.reason === "reload" ? "reload" : "exit");
		} else if (paused?.owner.sessionManager === ctx.sessionManager) {
			if (event.reason !== "reload") finishPausedForeground();
			else {
				// The old print runner becomes stale on reload, not on quit. The
				// parked handoff belongs to the session, not that runner's context.
				paused.cancel();
				paused = undefined;
			}
		}
	});
}
