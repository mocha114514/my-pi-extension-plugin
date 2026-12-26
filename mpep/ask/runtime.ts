import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	askOwner, askResultDetails, createAskCard, getAskBridge, provideAskBridge, readAskChannel,
	sameAskOwner, type AskOwner,
} from "../shared/ask.ts";
import { COMPACTION_HANDOFF, matchesCompaction, type CompactionHandoff } from "../shared/compaction-request.ts";
import { reportAttention } from "../shared/human-attention.ts";
import { AskInbox } from "./core.ts";
import { AskDelivery } from "./delivery.ts";
import { AskHistory } from "./history.ts";
import type { installAskWidget } from "./widget.ts";

// Only a local execution creates a candidate. History and remounts can
// restore a card, but cannot manufacture a new attention request.
type Attention = { callId: string; signal?: AbortSignal } | { token: object };

interface Binding extends AskOwner {
	inbox: AskInbox;
	attention: Map<string, Attention>;
	unpublish: () => void;
	widget?: ReturnType<typeof installAskWidget>;
}

function syncAttention(session: Binding, ctx: ExtensionContext, phase: "commit" | "discard" | "refresh"): void {
	for (const [id, item] of session.attention) {
		const saved = session.inbox.history.waiting.get(id);
		if ("token" in item) {
			if (saved && saved.answer === undefined) continue;
			session.attention.delete(id);
			reportAttention(ctx, "withdraw", item.token);
			continue;
		}
		if (phase === "refresh") continue;
		// finishTurn validates nested receipts and applies any early answers.
		if (phase !== "commit" || !session.widget || item.signal?.aborted ||
			saved?.callId !== item.callId || saved.answer !== undefined) {
			session.attention.delete(id);
			continue;
		}
		const token = {};
		session.attention.set(id, { token });
		reportAttention(ctx, "question", token);
	}
}

/** Keep the transport and UI local to this extension runtime, not the shared import. */
export function installAsk(pi: ExtensionAPI, mount: typeof installAskWidget, env: NodeJS.ProcessEnv): () => void {
	let current: Binding | undefined;
	let handoffContext: ExtensionContext | undefined;

	function matches(session: Binding, ctx: ExtensionContext): boolean {
		return sameAskOwner(session, askOwner(ctx));
	}

	function requireSession(ctx: ExtensionContext): Binding {
		if (!current || !matches(current, ctx)) throw new Error("Ask is not active for this session.");
		return current;
	}

	function retire(): void {
		const previous = current;
		current = undefined;
		handoffContext = undefined;
		if (!previous) return;
		previous.unpublish();
		previous.inbox.clear();
		previous.widget?.dispose();
	}

	function start(ctx: ExtensionContext, navigated = false): void {
		const owner = askOwner(ctx);
		if (!owner) return retire();
		if (!current || !sameAskOwner(current, owner)) {
			retire();
			const history = new AskHistory(pi, owner.manager);
			// Direct SDK disposal invalidates the runner without changing the manager
			// or emitting shutdown. Check the captured context before a delayed flush.
			const delivery: AskDelivery = new AskDelivery(pi, ctx, () =>
				current?.inbox.delivery === delivery && matches(current, ctx),
				history,
			);
			const inbox = new AskInbox(delivery, history);
			// Serving children does not require an upward channel of our own.
			const unpublish = provideAskBridge(pi, request => {
				if (current?.inbox !== inbox) return;
				return inbox.register(request);
			}, ctx);
			current = { ...owner, inbox, unpublish, attention: new Map() };
		}

		handoffContext = ctx;
		// SDK UI rebinding can emit session_start again for the same session.
		// Keep its questions and host bindings, but retire the old UI callbacks.
		const session = current;
		const oldWidget = session.widget;
		session.widget = undefined;
		oldWidget?.dispose();
		const local = ctx.mode === "tui" && ctx.hasUI;
		session.inbox.bindLocal(local, navigated);
		if (navigated) session.attention.clear();
		syncAttention(session, ctx, local ? "refresh" : "discard");
		if (!local) return;
		const widget: ReturnType<typeof installAskWidget> = mount(ctx, () => session.inbox.pending(), (id, answer) => {
			if (current !== session || session.widget !== widget || !matches(session, ctx)) return;
			if (session.inbox.confirm(id, answer)) {
				syncAttention(session, ctx, "refresh");
				widget.changed();
			}
		});
		session.widget = widget;
		if (session.inbox.pending().length) widget.changed();
	}

	pi.registerTool({
		name: "ask",
		label: "Ask",
		exposure: "model-only",
		description: [
			"Ask one question of the local user or your direct parent agent. Returns immediately, not an answer.",
			"Call once per question. Continue unrelated work; never guess a pending decision or treat it as approval.",
			"When blocked, stop naturally without polling or claiming completion. Answers will resume the work.",
			"If a local user's written reply seeks clarification or discussion instead of deciding, that choice remains pending, not approved.",
			"Call ask again to address their specific concern and restate the choice in a new self-contained card, not in chat.",
		].join(" "),
		parameters: Type.Object({
			question: Type.String({ minLength: 1, description: "One self-contained question." }),
			options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
				description: "Suggested answers. Omit or pass [] for free text. A written answer is always allowed.",
			})),
		}, { additionalProperties: false }),
		async execute(callId, params, signal, _update, ctx) {
			const session = requireSession(ctx);
			signal?.throwIfAborted();
			if (!params.question.trim() || params.options?.some(option => !option.trim())) {
				throw new Error("Provide a non-empty question and omit blank options.");
			}
			const card = createAskCard(params.question, params.options);
			const channel = ctx.mode === "rpc" ? readAskChannel(env) : undefined;
			if (ctx.mode === "tui" && ctx.hasUI && session.widget) {
				session.inbox.add(callId, card, signal);
				session.attention.set(card.questionId, { callId, signal });
				session.widget.changed();
			} else if (!channel) {
				throw new Error("Ask requires the local interactive UI or an explicit direct-parent RPC channel.");
			}
			// The parent reads the final tool result, not an event on this process's bus.
			return {
				content: [{ type: "text", text: `Question for ${channel ? "direct parent" : "local user"} pending: ${card.questionId}` }],
				details: channel ? askResultDetails(channel, card) : { card },
			};
		},
	});

	pi.registerTool({
		name: "ask_reply",
		label: "Reply to child",
		exposure: "model-only",
		description: [
			"Answer one direct child's pending question by its exact questionId. The original task fixes the recipient.",
			"Use an option's text or write an answer. This is your reply, not a user approval.",
			"If the decision is not yours, use ask and wait for the actual answer before replying.",
		].join(" "),
		parameters: Type.Object({
			questionId: Type.String({ minLength: 1, description: "ID from the direct-child question notice." }),
			answer: Type.String({ minLength: 1, description: "Option text or a written answer, not an option index." }),
		}, { additionalProperties: false }),
		async execute(_callId, params, signal, _update, ctx) {
			const session = requireSession(ctx);
			signal?.throwIfAborted();
			// A retained tool definition must not bypass a disabled or retired binding.
			if (!getAskBridge(pi, ctx)) throw new Error("Ask is not active for this session.");
			const details = await session.inbox.reply(params.questionId, params.answer, signal);
			return {
				content: [{ type: "text", text: `Answer accepted by ${details.source} (${details.receipt}): ${details.questionId}` }],
				details,
			};
		},
	});

	const delivery = (ctx: ExtensionContext) => current && matches(current, ctx) ? current.inbox.delivery : undefined;
	const subscriptions = [
		pi.on("session_start", (_event, ctx) => start(ctx)),
		pi.on("session_shutdown", retire),
		pi.events.on(COMPACTION_HANDOFF, value => {
			const signal = value as CompactionHandoff;
			if (!current || signal?.request?.sessionManager !== current.manager ||
				signal.request.sessionId !== current.sessionId) return;
			// Delivery closes only the exact hold, even if its header was replaced.
			if (signal.kind === "hold" && !matchesCompaction(signal.request, handoffContext)) return;
			current.inbox.delivery.observeHandoff(signal);
		}),
		pi.on("session_before_tree", (_event, ctx) => delivery(ctx)?.beforeTree()),
		pi.on("session_tree", (_event, ctx) => {
			if (!current || !matches(current, ctx)) return;
			// Rebuild before releasing held mail. Remount even for a shared
			// ancestor so callbacks dispatched by the old frame cannot answer it.
			if (current.inbox.history.active) start(ctx, true);
			current.inbox.delivery.treeReady();
		}),
		pi.on("tool_execution_end", (event, ctx) => {
			if (!current || !matches(current, ctx) || !current.inbox.toolEnded(event)) return;
			for (const [id, item] of current.attention) {
				if ("callId" in item && item.callId === event.toolCallId) current.attention.delete(id);
			}
			current.widget?.changed();
		}),
		pi.on("session_before_compact", (event, ctx) => delivery(ctx)?.beforeCompact(event)),
		pi.on("session_compact", (event, ctx) => delivery(ctx)?.compactEnded(event.reason, event.willRetry)),
		pi.on("session_compact_failed", (event, ctx) => delivery(ctx)?.compactEnded(event.reason, false)),
		pi.on("before_agent_start", (event, ctx) => {
			// An admitted user prompt also proves a cancelled navigation has ended.
			if (event.messageType === "user") delivery(ctx)?.treeReady();
		}),
		pi.on("agent_start", (_event, ctx) => delivery(ctx)?.agentStarted()),
		pi.on("turn_start", (_event, ctx) => delivery(ctx)?.steers.startTurn()),
		pi.on("message_start", ({ message }, ctx) => delivery(ctx)?.observeStart(message)),
		pi.on("turn_end", (event, ctx) => {
			const outbox = delivery(ctx);
			if (event.message?.role === "assistant") outbox?.observeReply(event.message.stopReason, event.messageEntryId);
			outbox?.steers.observeQueue(event.context.pendingMessages);
			// The queue preview predates a steer sent by an early confirmation.
			if (!outbox || !current) return;
			try {
				if (current.inbox.finishTurn(event.toolResultEntryIds)) current.widget?.changed();
			} catch (error) {
				// An early click hid the provisional card. If its confirmation
				// could not be saved, the proven question must be actionable again.
				current.widget?.changed();
				throw error;
			} finally {
				syncAttention(current, ctx, "commit");
			}
		}),
		pi.on("agent_before_settle", (event, ctx) => delivery(ctx)?.steers.observeQueue(event.context.pendingMessages)),
		pi.on("context", ({ messages }, ctx) => delivery(ctx)?.project(messages)),
		pi.on("context_with_system", ({ messages }, ctx) => delivery(ctx)?.verifyProjection(messages)),
		pi.on("message_end", ({ message }, ctx) => {
			if (message.role === "assistant") delivery(ctx)?.messageEnded(message);
			if (message.role === "custom") return delivery(ctx)?.guardAnswer(message);
		}),
		pi.on("agent_settled", (event, ctx) => {
			if (!current || !matches(current, ctx)) return;
			// An aborted run may leave no turn_end for an in-flight call.
			if (current.inbox.discardUnresolved()) current.widget?.changed();
			syncAttention(current, ctx, "discard");
			current.inbox.delivery.agentSettled(event.aborted);
		}),
	];
	return () => {
		for (const unsubscribe of subscriptions) unsubscribe();
		retire();
	};
}
