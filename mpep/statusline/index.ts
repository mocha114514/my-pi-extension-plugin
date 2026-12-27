import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getLocale, t } from "../shared/i18n/index.ts";
import { canUsePopup, popupPress } from "../shared/exclusive-popup.ts";
import { setEditorStatusSlot } from "../shared/editor/status-row.ts";
import { isPluginEnabled } from "../manager/preferences.ts";
import { showGitPreview } from "./git/preview.ts";
import { installRadiusBilling } from "./billing.ts";
import { createModelStatusCache, formatModelStatus } from "./model-status.ts";
import { createSessionUsageCache } from "./session-usage.ts";
import {
	formatGitStatus,
	GitStatusTracker,
	type GitStatusDisplay,
	type GitStatusSnapshot,
	type GitStatusSource,
	type GitStatusToken,
} from "../shared/git/status.ts";

// ── ANSI Colors (high-contrast bright colors, consistent with statusline.py) ──
const CYAN = "\x1b[96m"; // Model name and right-side info
const GREEN = "\x1b[92m"; // Project root directory
const BLUE = "\x1b[94m"; // Session name
const YELLOW = "\x1b[93m"; // Normal token display
const LIGHT_PINK = "\x1b[38;2;255;182;193m"; // Git branch and status
const GRAY = "\x1b[90m"; // Separator
const ORANGE = "\x1b[38;5;214m"; // Context warning (>80%)
const RED_BRIGHT = "\x1b[91m"; // Context danger (>95%) and git merge conflicts
const RESET = "\x1b[0m";

/** Reconcile asynchronous changes that have no dedicated extension event. */
const CHECK_INTERVAL_MS = 1000;
/** How often the git area re-probes on its own. A round ending or a single click skips the wait. */
const GIT_REFRESH_INTERVAL_MS = 10_000;
/** How long the "refreshed" marker stays visible after an on-demand refresh. */
const GIT_REFRESH_MARKER_MS = 1500;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatContextTokens(count: number): string {
	if (count <= 0) return "0k";
	if (count < 1000) return `${(count / 1000).toFixed(1)}k`;
	return `${Math.round(count / 1000)}k`;
}

/** Left cluster + right-aligned cluster on one row; left truncates first when tight. */
function composeLeftRight(left: string, right: string, width: number): string {
	if (width <= 0) return "";
	if (!right) return truncateToWidth(left, width, "...");
	const rightWidth = visibleWidth(right);
	if (rightWidth >= width) return truncateToWidth(right, width, "...");
	const gap = 1;
	const leftBudget = width - rightWidth - gap;
	const fittedLeft = leftBudget > 0 ? truncateToWidth(left, leftBudget, "...") : "";
	const pad = Math.max(gap, width - visibleWidth(fittedLeft) - rightWidth);
	return `${fittedLeft}${" ".repeat(pad)}${right}`;
}

/**
 * Render the right-aligned git area: `branch ✓` when there is nothing to report, otherwise
 * `branch ● <tokens>` with conflicts in the alert colour and an optional "refreshed" marker.
 * Returns "" when there is no snapshot, which makes the whole area disappear.
 */
function buildGitText(
	display: GitStatusDisplay | null,
	extra: GitStatusToken[],
	markerLabel: string | null,
): string {
	if (!display) return "";
	const tokens = [...display.tokens, ...extra];
	const body =
		tokens.length === 0
			? `${display.branch} ✓`
			: `${display.branch} ● ${tokens
					.map(token => (token.alarm ? `${RED_BRIGHT}${token.text}${LIGHT_PINK}` : token.text))
					.join(" ")}`;
	const marker = markerLabel === null ? "" : ` ${GRAY}${markerLabel}${RESET}`;
	return `${LIGHT_PINK}${body}${RESET}${marker}`;
}

/**
 * Upstream divergence, spelled out instead of drawn as arrows: `↑1↓1` read as "up one, down one"
 * rather than "one commit to push, one to pull", so the wording comes from the locale table.
 * These counters describe the last fetch, not the current state of the remote.
 */
function buildDivergenceTokens(snapshot: GitStatusSnapshot): GitStatusToken[] {
	const tokens: GitStatusToken[] = [];
	if (snapshot.ahead > 0) tokens.push({ text: t("status.gitAhead", { count: snapshot.ahead }), alarm: false });
	if (snapshot.behind > 0) tokens.push({ text: t("status.gitBehind", { count: snapshot.behind }), alarm: false });
	return tokens;
}

export default function (pi: ExtensionAPI) {
	if (!isPluginEnabled("statusline")) return;
	registerStatusline(pi);
}

export function registerStatusline(
	pi: ExtensionAPI,
	source?: GitStatusSource,
	openPreview: typeof showGitPreview = showGitPreview,
) {
	let active: { tracker: GitStatusTracker; dispose(): void } | undefined;
	const sessionUsage = createSessionUsageCache();
	const modelStatus = createModelStatusCache();
	const billingLabel = installRadiusBilling(pi);
	const invalidateStats = () => {
		sessionUsage.invalidate();
		modelStatus.invalidate();
	};

	pi.on("session_start", (_event, ctx) => {
		// A rebind can move this runner to a different UI without disposing the old footer.
		active?.dispose();
		invalidateStats();
		const ui = ctx.ui;
		ui.setFooter((tui, _theme, footerData) => {
			// Geometry of the git area in the last render, shared by refresh and preview clicks.
			let gitRegion: { start: number; end: number } | null = null;
			let closePreview: (() => void) | undefined;
			let previewRequested: (() => boolean) | undefined;
			let press: (() => boolean) | undefined;

			let disposed = false;
			let markerTimer: ReturnType<typeof setTimeout> | undefined;
			let markedAt = 0;
			let gitState = JSON.stringify([ctx.cwd, null]);
			const tracker = new GitStatusTracker({
				source,
				intervalMs: GIT_REFRESH_INTERVAL_MS,
				getCwd: () => ctx.cwd,
				onUpdate() {
					if (disposed) return;
					// A gesture can finish without changing any visible counter.
					tryOpenPreview();
					// Probes return a new object even when all visible counters are unchanged.
					const next = JSON.stringify([tracker.getProjectRoot(ctx.cwd), tracker.getSnapshot()]);
					const refreshedAt = tracker.getLastManualRefreshAt();
					if (next === gitState && refreshedAt === markedAt) return;
					gitState = next;
					if (refreshedAt !== markedAt) {
						markedAt = refreshedAt;
						clearTimeout(markerTimer);
						markerTimer = setTimeout(() => {
							markerTimer = undefined;
							if (!disposed) tui.requestRender();
						}, GIT_REFRESH_MARKER_MS);
						markerTimer.unref();
					}
					tui.requestRender();
				},
			});

			// The second click can arrive on either side of the manual probe's
			// completion. Consume the request once, never on a later recovery.
			function tryOpenPreview(): void {
				if (disposed || !previewRequested || closePreview) return;
				const root = tracker.getPreviewRoot();
				if (root === undefined) return;
				const stillRequested = previewRequested;
				previewRequested = undefined;
				if (!root || !stillRequested()) return;
				closePreview = openPreview({
					tui,
					theme: () => ui.theme,
					root,
					onClose: () => { closePreview = undefined; },
				});
			}

			const modelSlot = setEditorStatusSlot(
				ui,
				"right",
				() => ({
					invalidate() {},
					render(width: number): string[] {
						if (disposed || width <= 0) return [""];

						const text = formatModelStatus(
							ctx.model,
							ctx.thinkingLevel,
							footerData.getAvailableProviderCount() > 1,
							modelStatus.read(ctx).route,
							width,
						);
						return [`${CYAN}${text}${RESET}`];
					},
				}),
			);

			// Reactively listen for branch switches and refresh automatically
			const unsubBranch = footerData.onBranchChange(() => {
				tracker.refresh();
			});

			// Compare against the last painted values, not the last poll: a transient
			// change might have been rendered and then reverted between ticks.
			// The model cache also tracks session, leaf and routed context-window changes.
			const readInputs = () => {
				const status = modelStatus.read(ctx);
				const sessionName = ctx.sessionManager.getSessionName();
				const billing = billingLabel(ctx);
				const extStatuses = footerData.getExtensionStatuses();
				const keys: unknown[] = [
					status, sessionName, billing, ctx.cwd, getLocale(),
					status.selected?.id, status.selected?.provider, status.selected?.reasoning,
					ctx.thinkingLevel, footerData.getAvailableProviderCount() > 1,
				];
				// Pi mutates its status map in place.
				for (const [key, value] of extStatuses) keys.push(key, value);
				return { status, sessionName, billing, extStatuses, keys };
			};
			let painted: unknown[] | undefined;
			const checkTimer = setInterval(() => {
				if (disposed || !painted) return;
				const { keys } = readInputs();
				if (keys.length === painted.length && painted.every((value, i) => value === keys[i])) return;
				painted = undefined;
				tui.requestRender();
			}, CHECK_INTERVAL_MS);
			checkTimer.unref();

			const dispose = () => {
				if (disposed) return;
				disposed = true;
				unregister();
				clearInterval(checkTimer);
				clearTimeout(markerTimer);
				closePreview?.();
				tracker.stop();
				if (active?.tracker === tracker) active = undefined;
				unsubBranch();
				modelSlot.dispose();
			};
			// Direct SDK disposal skips session_shutdown. Pi 1.11 invalidates the
			// owning runner before broadcasting to all sessions with the same ID.
			const manager = ctx.sessionManager;
			const unregister = registerSessionResourceCleanup(id => {
				if (id !== undefined && id !== manager.getSessionId()) return;
				try {
					void ctx.modelRegistry;
					return;
				} catch (error) {
					if (!(error instanceof Error) || !error.message.startsWith("This extension ctx is stale after session replacement or reload.")) throw error;
				}
				dispose();
			});
			active = { tracker, dispose };
			tracker.start();
			return {
				dispose,
				invalidate() {},
				render(width: number): string[] {
					if (disposed) return [];
					// ── 1. Aggregate cumulative tokens and cost from the whole session ──
					const { input, output, cacheRead, cacheWrite, cost, latestCacheHitRate } =
						sessionUsage.read(ctx.sessionManager);

					const totalPromptTokens = input + cacheRead + cacheWrite;
					const overallCacheHitRate =
						totalPromptTokens > 0 ? (cacheRead / totalPromptTokens) * 100 : undefined;

					const tokenParts: string[] = [];
					if (input) tokenParts.push(`↑${formatTokens(input)}`);
					if (output) tokenParts.push(`↓${formatTokens(output)}`);
					const cacheParts: string[] = [`R${formatTokens(cacheRead)}`];
					if (cacheWrite) cacheParts.push(`W${formatTokens(cacheWrite)}`);
					const latestHitText = latestCacheHitRate === undefined ? "?" : `${latestCacheHitRate.toFixed(1)}%`;
					const overallHitText = overallCacheHitRate === undefined ? "?" : `${overallCacheHitRate.toFixed(1)}%`;
					cacheParts.push(`CH${latestHitText}(avg ${overallHitText})`);

					const cumulativeStr = tokenParts.length > 0 ? tokenParts.join(" ") : "↑0 ↓0";

					// ── 2. Context window stats (compact k format with alert colors) ──
					const { status, sessionName, billing, extStatuses, keys } = readInputs();
					painted = keys;
					const contextUsage = status.context;
					const usedTokens = contextUsage?.tokens;
					const maxTokens = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const pct = contextUsage?.percent;

					const usedStr = usedTokens == null ? "?" : formatContextTokens(usedTokens);
					const maxStr = formatContextTokens(maxTokens);
					const pctStr = pct == null ? "?" : `${pct.toFixed(1)}%`;
					const contextText = `${usedStr} / ${maxStr} tokens (${pctStr})`;

					let contextColor = YELLOW;
					if (pct != null && pct > 95) {
						contextColor = RED_BRIGHT;
					} else if (pct != null && pct > 80) {
						contextColor = ORANGE;
					}

					// ── 3. Line 1: project root [• session name]          git (right) ──
					const line1Left = sessionName
						? `${GREEN}${tracker.getProjectRoot(ctx.cwd)}${RESET} ${GRAY}•${RESET} ${BLUE}${sessionName}${RESET}`
						: `${GREEN}${tracker.getProjectRoot(ctx.cwd)}${RESET}`;
					const snapshot = tracker.getSnapshot();
					const markerVisible = markerTimer !== undefined;
					const gitText = buildGitText(
						snapshot ? formatGitStatus(snapshot, t("status.gitDetached")) : null,
						snapshot ? buildDivergenceTokens(snapshot) : [],
						markerVisible ? t("status.gitRefreshed") : null,
					);
					// The git area is right-aligned, so recording its column span here is enough
					// for a later double click to be hit-tested against it.
					gitRegion =
						gitText === "" ? null : { start: Math.max(0, width - visibleWidth(gitText)), end: width };

					// ── 4. Line 2: input/output • cache • context tokens • cost ──
					const usageParts = [
						`${YELLOW}${cumulativeStr}${RESET}`,
						`${YELLOW}${cacheParts.join(" ")}${RESET}`,
						`${contextColor}${contextText}${RESET}`,
					];
					if (cost || billing) {
						usageParts.push(`${YELLOW}$${cost.toFixed(3)}${billing ? ` ${billing}` : ""}${RESET}`);
					}
					const line2Left = usageParts.join(` ${GRAY}•${RESET} `);

					const line1 = composeLeftRight(line1Left, gitText, width);
					const line2 = truncateToWidth(line2Left, width, "...");

					const lines = [line1, line2];

					// Support text set by other extensions via ctx.ui.setStatus
					if (extStatuses.size > 0) {
						const sorted = Array.from(extStatuses.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim());
						lines.push(truncateToWidth(sorted.join(" "), width, "..."));
					}

					return lines;
				},
				/** Claim presses so the renderer reports clicks back to this footer.
				 * A first click refreshes; the second toggles the whole Git browser.
				 */
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (disposed || event.y !== 0 || event.button !== "left") return undefined;
					if (event.type !== "press" && event.type !== "click") return undefined;
					if (gitRegion === null || event.x < gitRegion.start || event.x >= gitRegion.end) return undefined;
					if (event.type === "press") {
						press = popupPress(tui);
						return { handled: true };
					}
					const valid = press;
					press = undefined;
					if (!(valid?.() ?? canUsePopup(tui))) return { handled: true };
					if ((event.clickCount ?? 1) === 1) {
						previewRequested = undefined;
						tracker.refresh({ manual: true });
					} else if (event.clickCount === 2) {
						if (closePreview) closePreview();
						else {
							previewRequested = popupPress(tui);
							tryOpenPreview();
						}
					}
					return { handled: true };
				},
			};
		});
	});

	// An append followed by navigation can restore the cached leaf before a render.
	pi.on("session_shutdown", () => active?.dispose());
	pi.on("session_tree", invalidateStats);
	pi.on("session_compact", invalidateStats);
	pi.on("model_select", modelStatus.invalidate);

	// A finished round usually means files just changed, so probe without waiting for the next poll.
	pi.on("agent_settled", () => {
		active?.tracker.refresh();
	});
}
