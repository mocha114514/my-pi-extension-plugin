import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { askResultDetails, createAskCard, provideAskBridge, readAskChannel } from "../shared/ask.ts";
import { AskInbox } from "./core.ts";
import type { installAskWidget } from "./widget.ts";

interface Binding {
	manager: ExtensionContext["sessionManager"];
	sessionId: string;
	inbox: AskInbox;
	unpublish: () => void;
	widget?: ReturnType<typeof installAskWidget>;
}

/** Keep the transport and UI local to this extension runtime, not the shared import. */
export function installAsk(pi: ExtensionAPI, mount: typeof installAskWidget, env: NodeJS.ProcessEnv): () => void {
	let current: Binding | undefined;

	function matches(session: Binding, ctx: ExtensionContext): boolean {
		return session.manager === ctx.sessionManager && session.sessionId === ctx.sessionManager.getSessionId();
	}

	function requireSession(ctx: ExtensionContext): Binding {
		if (!current || !matches(current, ctx)) throw new Error("Ask is not active for this session.");
		return current;
	}

	function retire(): void {
		const previous = current;
		current = undefined;
		if (!previous) return;
		previous.unpublish();
		previous.inbox.clear();
		previous.widget?.dispose();
	}

	function start(ctx: ExtensionContext): void {
		if (!current || !matches(current, ctx)) {
			retire();
			const manager = ctx.sessionManager;
			const sessionId = manager.getSessionId();
			const inbox = new AskInbox(pi, ctx);
			// Serving children does not require an upward channel of our own.
			const unpublish = provideAskBridge(pi, request => {
				if (current?.inbox !== inbox || manager.getSessionId() !== sessionId) return;
				return inbox.register(request);
			});
			current = { manager, sessionId, inbox, unpublish };
		}

		// SDK UI rebinding can emit session_start again for the same session.
		// Keep its questions and host bindings, but retire the old UI callbacks.
		const session = current;
		const oldWidget = session.widget;
		session.widget = undefined;
		oldWidget?.dispose();
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const widget: ReturnType<typeof installAskWidget> = mount(ctx, () => session.inbox.pending(), (id, answer) => {
			if (current !== session || session.widget !== widget || !matches(session, ctx)) return;
			if (session.inbox.confirm(id, answer)) widget.changed();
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
		].join(" "),
		parameters: Type.Object({
			question: Type.String({ minLength: 1, description: "One self-contained question." }),
			options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
				description: "Suggested answers. Omit or pass [] for free text. A written answer is always allowed.",
			})),
		}, { additionalProperties: false }),
		async execute(_callId, params, signal, _update, ctx) {
			const session = requireSession(ctx);
			signal?.throwIfAborted();
			if (!params.question.trim() || params.options?.some(option => !option.trim())) {
				throw new Error("Provide a non-empty question and omit blank options.");
			}
			const card = createAskCard(params.question, params.options);
			const channel = ctx.mode === "rpc" ? readAskChannel(env) : undefined;
			if (ctx.mode === "tui" && ctx.hasUI && session.widget) {
				session.inbox.add(card);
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
			const details = await session.inbox.reply(params.questionId, params.answer);
			return {
				content: [{ type: "text", text: `Answer accepted by ${details.source} (${details.receipt}): ${details.questionId}` }],
				details,
			};
		},
	});

	const receipts = (ctx: ExtensionContext) => current && matches(current, ctx) ? current.inbox.steers : undefined;
	const subscriptions = [
		pi.on("session_start", (_event, ctx) => start(ctx)),
		pi.on("session_shutdown", retire),
		pi.on("turn_start", (_event, ctx) => receipts(ctx)?.startTurn()),
		pi.on("message_start", ({ message }, ctx) => {
			// The actual head may belong to another extension in one-at-a-time mode.
			if (message.role === "custom") receipts(ctx)?.observeStart(message, message.details);
		}),
		pi.on("turn_end", (event, ctx) => receipts(ctx)?.observeQueue(event.context.pendingMessages)),
		pi.on("agent_before_settle", (event, ctx) => receipts(ctx)?.observeQueue(event.context.pendingMessages)),
		pi.on("context", ({ messages }, ctx) => {
			// Recover only on an existing request. Never restart a run stopped by Escape
			// or append another history entry. A failed request gets another chance.
			const missing = receipts(ctx)?.projectMissing();
			if (!missing?.length) return;
			const recovered = missing.map(notice => ({ ...notice, role: "custom" as const, timestamp: Date.now() }));
			return { messages: [...messages, ...recovered] };
		}),
		pi.on("message_end", ({ message }, ctx) => {
			if (message.role === "assistant") receipts(ctx)?.finishProjection(message.stopReason);
		}),
	];
	return () => {
		for (const unsubscribe of subscriptions) unsubscribe();
		retire();
	};
}
