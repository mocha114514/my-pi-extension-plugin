import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { OverlayHandle } from "@earendil-works/pi-tui";
import {
	DELETE_CANCEL_PREFIX,
	decodeDeleteDecision,
	encodeDeleteRequest,
	type DeleteApprovalDecision,
	type DeleteApprovalRequest,
} from "../shared/delete-approval.ts";
import { DeleteApprovalPanel, type DeleteApprovalPrompt } from "./panel.ts";

export const HUMAN_APPROVAL_TIMEOUT_MS = 60_000;
export type HumanDecision = "approved" | "denied" | "cancelled" | "timeout";

/** One visible human dialog at a time; queued requests do not spend their 60s. */
export class ApprovalQueue {
	private readonly waiting = new Set<() => Promise<void>>();
	private running = false;

	/** A retired waiter must settle even if an unrelated dialog stays open.
	 * Once dequeued, askHuman owns cancellation and the 60-second deadline. */
	run<T>(work: () => Promise<T>, cancel?: { signal: AbortSignal; value: T }): Promise<T> {
		if (cancel?.signal.aborted) return Promise.resolve(cancel.value);
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				if (cancel && this.waiting.delete(start)) resolve(cancel.value);
			};
			const start = async () => {
				cancel?.signal.removeEventListener("abort", onAbort);
				try { resolve(await work()); }
				catch (error) { reject(error); }
			};
			this.waiting.add(start);
			cancel?.signal.addEventListener("abort", onAbort, { once: true });
			if (!this.running) {
				this.running = true;
				queueMicrotask(() => void this.drain());
			}
		});
	}

	private async drain(): Promise<void> {
		// Set iteration preserves FIFO and includes additions while work is pending.
		for (const start of this.waiting) {
			this.waiting.delete(start);
			await start();
		}
		this.running = false;
	}
}

/**
 * Keep a real deadline in addition to Pi's visual countdown. An RPC UI that
 * ignores the native timeout must not leave human approval pending forever.
 * The first option is denial, so pressing Enter never approves by default.
 */
export function askHuman(
	ui: Pick<ExtensionUIContext, "select" | "custom">,
	prompt: DeleteApprovalPrompt,
	signal: AbortSignal,
	mode: ExtensionContext["mode"],
	onVisible?: () => void,
): Promise<HumanDecision> {
	if (signal.aborted) return Promise.resolve("cancelled");
	return new Promise((resolve, reject) => {
		const controller = new AbortController();
		const deadline = Date.now() + HUMAN_APPROVAL_TIMEOUT_MS;
		let settled = false;
		let closePanel: (() => void) | undefined;
		let refreshTimer: ReturnType<typeof setInterval> | undefined;
		const finish = (decision: HumanDecision) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(decision);
		};
		const onAbort = () => finish("cancelled");
		const timer = setTimeout(() => finish("timeout"), HUMAN_APPROVAL_TIMEOUT_MS);
		const cleanup = () => {
			clearTimeout(timer);
			clearInterval(refreshTimer);
			signal.removeEventListener("abort", onAbort);
			controller.abort();
			closePanel?.();
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		// Register the real deadline before opening either UI. Scrolling and
		// redraws never extend it, and an unanswered dialog remains a timeout.
		try {
			let choice: Promise<string | undefined>;
			if (mode === "tui") {
				let cancelPanel: (() => void) | undefined;
				let overlay: OverlayHandle | undefined;
				choice = ui.custom<string | undefined>((tui, theme, keys, done) => {
					const panel = new DeleteApprovalPanel({
						prompt,
						theme,
						rows: () => tui.terminal.rows,
						columns: () => tui.terminal.columns,
						overlay: () => overlay,
						remainingSeconds: () => Math.max(0, Math.ceil((deadline - Date.now()) / 1_000)),
						matches: (data, action) => keys.matches(data, action),
						choose: done,
					});
					cancelPanel = () => {
						panel.dispose();
						done(undefined);
					};
					if (!settled) refreshTimer = setInterval(() => tui.requestRender(), 1_000);
					return panel;
				}, {
					overlay: true,
					blocked: { kind: "permission", message: prompt.title },
					overlayOptions: {
						anchor: "center",
						width: "100%",
						maxHeight: "100%",
						margin: { left: 1, right: 1 },
					},
					onHandle: handle => {
						overlay = handle;
						// Pi mounts the overlay asynchronously. If approval already
						// settled, close this dialog as soon as its handle is assigned.
						closePanel = cancelPanel;
						if (settled) closePanel?.();
						else if (onVisible && cancelPanel && !signal.aborted && Date.now() < deadline) {
							// Mounting, not enqueueing, is the first actionable moment.
							try {
								if (handle.isHidden?.() || handle.isFocused?.() === false) return;
								const report = onVisible;
								onVisible = undefined;
								report();
							} catch { /* An optional observer cannot decide or cancel a request. */ }
						}
					},
				});
			} else {
				// RPC clients own their UI and cannot render terminal components.
				choice = ui.select(`${prompt.title}\n${prompt.body}`, [prompt.labels.deny, prompt.labels.approve], {
					timeout: HUMAN_APPROVAL_TIMEOUT_MS,
					signal: controller.signal,
					blockedKind: "permission",
				});
			}
			choice.then(value => {
				// A delayed timer can lose the race to a queued UI response after sleep.
				// Keep cancellation distinct, but never accept a choice past the deadline.
				if (signal.aborted || (value !== prompt.labels.approve && value !== prompt.labels.deny)) {
					finish("cancelled");
				} else if (Date.now() >= deadline) {
					finish("timeout");
				} else {
					finish(value === prompt.labels.approve ? "approved" : "denied");
				}
			}, fail);
		} catch (error) {
			fail(error);
		}
	});
}

/**
 * Child approvals intentionally have NO deadline. The original tool_call stays
 * suspended until the host answers; abort/shutdown is cancellation, not an
 * approval timeout. Cancellation also retires the parent's pending record.
 * This does not remove a caller's independent execution deadline (e.g. an
 * explicit codemode timeout_ms). Pi exposes an agent-run signal here, not the
 * nested tool's signal; its execution layer still rejects cancelled calls after
 * the hook returns.
 */
export async function askSupervisor(
	ui: Pick<ExtensionUIContext, "select" | "notify">,
	request: DeleteApprovalRequest,
	signal: AbortSignal,
): Promise<DeleteApprovalDecision> {
	const cancelled = { decision: "deny", reason: "Deletion approval was cancelled." } as const;
	if (signal.aborted) return cancelled;
	let onAbort: () => void = () => {};
	const aborted = new Promise<undefined>(resolve => {
		onAbort = () => {
			try { ui.notify(DELETE_CANCEL_PREFIX + request.toolCallId, "info"); }
			catch { /* A closing transport cannot authorize the pending deletion. */ }
			resolve(undefined);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const response = await Promise.race([
			ui.select(encodeDeleteRequest(request), ["deny", "approve"], { signal }),
			aborted,
		]);
		if (signal.aborted) return cancelled;
		return decodeDeleteDecision(response) ?? {
			decision: "deny",
			reason: "No valid deletion approval was received.",
		};
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
