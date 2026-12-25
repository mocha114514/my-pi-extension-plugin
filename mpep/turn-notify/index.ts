import type { ExtensionAPI, ExtensionContext, MessageEndEvent, SessionCompactFailedEvent } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { COMPACTION_HANDOFF, matchesCompaction, type CompactionHandoff, type CompactionRequest } from "../shared/compaction-request.ts";
import { formatCompactDuration } from "../shared/duration.ts";
import { listenForAttention, type AttentionKind } from "../shared/human-attention.ts";
import { t } from "../shared/i18n/index.ts";
import { notifyTurnComplete } from "./notify.ts";
import { ensureBubbleSound } from "./sound.ts";

const PLUGIN_ID = "turn-notify";
const QUESTION_BURST_MS = 1000;
const CHRISTINA_WORKER_ENV = "MPEP_CHRISTINA_WORKER";

type Outcome = "completed" | "toolStep" | "failed" | "truncated" | "aborted";
type Notifier = (title: string, body: string) => void;

/** One clock per logical reply. Pi retries inside the run, whereas forewarn
 * resumes with a separate user prompt after an intermediate settlement. */
export function createTurnNotify(notify: Notifier, now = Date.now) {
	let startMs: number | undefined;
	let outcome: Outcome | undefined;
	let held: CompactionRequest | undefined;
	let resumeText: string | undefined;
	let resumeInput = false;

	const seen = new WeakSet<object>();
	const awaiting = new Set<object>();
	let lastQuestion = -Infinity;

	const reset = (inherit = false) => {
		if (!inherit) {
			startMs = undefined;
			awaiting.clear();
		}
		outcome = undefined;
		held = undefined;
		resumeText = undefined;
		resumeInput = false;
	};

	return {
		reset() {
			reset();
			lastQuestion = -Infinity;
		},
		attention(kind: AttentionKind, token: object) {
			if (kind === "withdraw") {
				awaiting.delete(token);
				return;
			}
			if (seen.has(token)) return;
			seen.add(token);
			if (kind === "approval") {
				notify(t("turnNotify.title"), t("turnNotify.approval"));
				return;
			}
			// Notify on the leading edge, with no delayed work that could outlive
			// the UI. Even a coalesced card can still be awaiting an answer.
			awaiting.add(token);
			const time = now();
			if (time >= lastQuestion && time - lastQuestion < QUESTION_BURST_MS) return;
			lastQuestion = time;
			notify(t("turnNotify.title"), t("turnNotify.question"));
		},
		handoff(signal: CompactionHandoff) {
			if (signal.kind === "hold") {
				held = signal.request;
				resumeText = undefined;
				resumeInput = false;
			} else if (held === signal.request) {
				if (signal.kind === "resume") resumeText = signal.text;
				else if (signal.kind === "continued") held = undefined;
				else reset();
			}
		},
		input(source: string, text: string) {
			resumeInput = source === "extension" && resumeText === text;
		},
		beforeAgentStart(prompt: string | undefined) {
			// A cancelled, intercepted or superseded resume may never start.
			// Only a matching extension prompt may inherit the old clock. Native
			// retries do not go through before_agent_start again.
			const inherit = held && resumeInput && resumeText === prompt;
			reset(Boolean(inherit));
		},
		agentStart() {
			startMs ??= now();
			outcome = undefined;
		},
		messageEnd({ message }: Pick<MessageEndEvent, "message">) {
			if (message.role !== "assistant") return;
			switch (message.stopReason) {
				case "error": outcome = "failed"; break;
				case "length": outcome = "truncated"; break;
				case "aborted": outcome = "aborted"; break;
				case "pending":
				case "deferred": outcome = undefined; break;
				case "toolUse": outcome = "toolStep"; break;
				case "stop":
					outcome = message.content?.some(block => block.type === "toolCall") ? "toolStep" : "completed";
					break;
			}
		},
		compactionFailed(event: SessionCompactFailedEvent) {
			if (startMs === undefined || outcome === "aborted") return;
			// Pi can compact after a successful stop, even for overflow. Cancelling
			// that maintenance is not a run abort (agent_settled.aborted still wins).
			// A failed recovery may also report willRetry=false, so inspect the reply.
			if (outcome === "completed" && !event.willRetry) return;
			if (event.aborted) outcome = "aborted";
			else if (event.reason === "overflow" && event.errorMessage && outcome !== "truncated") outcome = "failed";
		},
		agentSettled(aborted = false) {
			if (aborted || outcome === "aborted") return reset();
			if (held) {
				outcome = undefined;
				return;
			}
			const result = outcome;
			const waiting = awaiting.size > 0 && (result === "completed" || result === "toolStep");
			const seconds = startMs === undefined ? undefined : (now() - startMs) / 1000;
			reset();
			if (!result || waiting) return;
			const elapsed = seconds === undefined ? undefined : formatCompactDuration(seconds);
			let body: string;
			if (result === "truncated") {
				body = elapsed === undefined ? t("turnNotify.truncated") : t("turnNotify.truncatedWithSeconds", { elapsed });
			} else if (result === "failed") {
				body = elapsed === undefined ? t("turnNotify.failed") : t("turnNotify.failedWithSeconds", { elapsed });
			} else {
				body = elapsed === undefined ? t("turnNotify.body") : t("turnNotify.bodyWithSeconds", { elapsed });
			}
			notify(t("turnNotify.title"), body);
		},
	};
}

// Pi 1.11 creates a ModelRegistry facade per runner, even when two sessions
// share a model runtime, bus or archive. Duplicate factories have distinct APIs.
interface Observer {
	owner: symbol;
	manager: ExtensionContext["sessionManager"];
	id: string;
	handler: ReturnType<typeof createTurnNotify>;
	detach: () => void;
}

const SLOT = Symbol.for("mpep.turn-notify.runners.v1");
const shared = globalThis as typeof globalThis & { [SLOT]?: WeakMap<object, Observer | null> };
const observers = shared[SLOT] ??= new WeakMap<object, Observer | null>();

function runnerKey(ctx: ExtensionContext) {
	// Direct SDK disposal detaches Pi bus listeners, but a queued dispatch may
	// still arrive. This getter only checks runner liveness and returns the facade.
	let registry: ExtensionContext["modelRegistry"];
	try { registry = ctx.modelRegistry; }
	catch { return; }
	return registry ?? ctx.sessionManager;
}

/** Observe, never claim, the request. Pi can share its bus between sessions. */
export function registerTurnNotifications(pi: ExtensionAPI, notify: Notifier, now = Date.now): void {
	const owner = Symbol();
	function observe(ctx: ExtensionContext, starting = false) {
		const key = runnerKey(ctx);
		if (!key) return;
		const current = observers.get(key);
		// SDK runs can precede bindExtensions. Only an explicit start may reopen
		// a closed binding; late messages must not recreate a notification.
		if (current === null && !starting) return;
		const manager = ctx.sessionManager;
		const id = manager.getSessionId();
		if (current && current.manager === manager && current.id === id) {
			return current.owner === owner ? current.handler : undefined;
		}

		current?.detach();
		const handler = createTurnNotify(notify, now);
		const offHandoff = pi.events.on(COMPACTION_HANDOFF, value => {
			const signal = value as CompactionHandoff;
			if (signal?.request?.sessionManager !== manager || signal.request.sessionId !== id) return;
			if (signal.kind === "hold" && !matchesCompaction(signal.request, ctx)) return;
			handler.handoff(signal);
		});
		const offAttention = listenForAttention(key, handler.attention);
		const detach = () => {
			offAttention();
			offHandoff();
		};
		observers.set(key, { owner, manager, id, handler, detach });
		return handler;
	}

	pi.on("session_start", (_event, ctx) => { observe(ctx, true); });
	pi.on("session_shutdown", (_event, ctx) => {
		const key = runnerKey(ctx);
		if (!key) return;
		const current = observers.get(key);
		if (current && current.owner !== owner) return;
		observers.set(key, null);
		current?.detach();
	});
	pi.on("session_tree", (_event, ctx) => observe(ctx)?.reset());
	pi.on("input", (event, ctx) => observe(ctx)?.input(event.source, event.text));
	pi.on("before_agent_start", (event, ctx) => {
		observe(ctx)?.beforeAgentStart(event.messageType === "user" ? event.prompt : undefined);
	});
	pi.on("agent_start", (_event, ctx) => observe(ctx)?.agentStart());
	// Keep a fallback for runs without a turn boundary. Other message_end
	// handlers can still replace the reply; turn_end sees the persisted result.
	pi.on("message_end", (event, ctx) => observe(ctx)?.messageEnd(event));
	pi.on("turn_end", (event, ctx) => observe(ctx)?.messageEnd(event));
	pi.on("session_compact_failed", (event, ctx) => observe(ctx)?.compactionFailed(event));
	pi.on("agent_settled", (event, ctx) => observe(ctx)?.agentSettled(event.aborted));
}

/**
 * Pops up a native system notification with a sound after the full agent run
 * settles. agent_end can fire before automatic retries or compaction retries,
 * so it must not trigger the completion notification.
 */
export default function turnNotify(pi: ExtensionAPI): void {
	// Suppress desktop notifications/sounds inside a background Christina worker so
	// only the foreground Christina session chimes when reporting back to the user.
	if (process.env[CHRISTINA_WORKER_ENV] === "1") return;
	if (!isPluginEnabled(PLUGIN_ID)) return;
	registerTurnNotifications(pi, (title, body) => notifyTurnComplete(title, body, ensureBubbleSound()));
}
