import { cards } from "../reading/bindings.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	InteractiveMode,
	type AgentSession,
	type AgentSessionEvent,
	type SessionEntry,
	type ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import type { ToolKey } from "../extension-types.ts";
import { endedKey, executingKey, latestCall, rendererKey, stageReplayTools } from "../state/tool-instances.ts";
import { completeProcessFolds } from "../state/process-fold.ts";
import {
	customEntryClaims,
	getMessageState,
	observeCustomEntry,
	observeCustomMessage,
	observeFinalAssistantText,
	sealActiveGroup,
	toolViews,
} from "../state/turn-manager.ts";

type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
type ChatMessage = Extract<AgentSessionEvent, { type: "message_start" }>["message"];
interface EntryComponent extends Component {
	setExpanded(expanded: boolean): void;
}

interface ChatHost {
	session: Pick<AgentSession, "extensionRunner">;
	streamingMessage?: AssistantMessage;
	pendingTools?: Map<string, ToolExecutionComponent>;
	chatContainer: { children: Component[]; removeChild(component: Component): void };
	entriesRenderedByBoundaryCompaction: Set<string>;
}

// Only suppressed instances need tracking. Replayed entries get fresh views and
// their claims are derived before Pi constructs the new transcript.
const suppressed = new Map<string, { component: EntryComponent; render: Component["render"] }>();
const displaced = new Map<ToolKey, ToolExecutionComponent>();

/**
 * Only a missing registration proves the entry has no UI. Don't invoke the renderer:
 * a bound component can start empty and become visible after an update or expansion.
 */
export function isArchiveOnly(session: Pick<AgentSession, "extensionRunner">, customType: string): boolean {
	const runner = session.extensionRunner;
	return typeof runner?.getEntryRenderer === "function" && runner.getEntryRenderer(customType) === undefined;
}

export function resetEntryCapture(): void {
	suppressed.clear();
	displaced.clear();
}

/** Return entries that never found an assistant host to their native position. */
export function releaseUnboundEntryViews(): void {
	for (const [id, { component, render }] of suppressed) {
		if (customEntryClaims.has(id)) continue;
		component.render = render;
		component.invalidate();
		suppressed.delete(id);
	}
}

function isPlaceholder(component: ToolExecutionComponent, key: ToolKey): boolean {
	return rendererKey(Reflect.get(component, "rendererState")) === key &&
		Reflect.get(component, "executionStarted") === false && Reflect.get(component, "result") === undefined;
}

const patchSlot = Symbol.for("mpep.turn-fold.entry-capture");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export function installEntryCapture(): () => void {
	patches[patchSlot]?.();
	const prototype = InteractiveMode.prototype;
	// A missing result can leave Pi's native component in pendingTools. Detach
	// only the superseded instance, keeping it reachable for an in-flight reply.
	function separatePending(host: ChatHost, id: string): void {
		const pending = host.pendingTools;
		const latest = latestCall(id);
		if (!pending || latest === undefined) return;

		// Pi creates a new component under the completed id, but still finalizes
		// every pending row on the next message_end. Retire only this call's
		// placeholder, never another call that is still waiting for its id.
		const placeholder = id ? pending.get("") : undefined;
		if (placeholder && isPlaceholder(placeholder, latest)) {
			pending.delete("");
			host.chatContainer.removeChild(placeholder);
		}

		const component = pending.get(id);
		if (!component) return;
		const owner = rendererKey(Reflect.get(component, "rendererState"));
		if (owner === undefined || owner === latest) return;
		pending.delete(id);
		if (owner === executingKey(id)) displaced.set(owner, component);
	}

	function finishStreamTools(host: ChatHost, message: AssistantMessage): void {
		const pending = host.pendingTools;
		const state = observeFinalAssistantText(message, host.streamingMessage, (call) => {
			// Pi awaits message_end before starting this response's calls. A one-shot
			// response has no message_update and therefore never mounted a native row.
			if (!pending || displaced.has(call.key) || latestCall(call.toolCallId) !== call.key) return false;
			const component = pending.get(call.toolCallId);
			if (!component) return !toolViews.has(call.key);
			if (!isPlaceholder(component, call.key)) return false;
			pending.delete(call.toolCallId);
			host.chatContainer.removeChild(component);
			return true;
		});
		if (!state || !pending) return;
		for (const [index, slot] of state.blocks) {
			if (slot === "text" || slot.type !== "tool" || slot.started) continue;
			const block = message.content[index];
			if (block.type !== "toolCall" || latestCall(block.id) !== slot.key) continue;
			separatePending(host, block.id);
			const component = pending.get(block.id);
			if (!component || !isPlaceholder(component, slot.key)) continue;
			if (Reflect.get(component, "toolName") !== block.name) {
				// On abort/error Pi writes its diagnostic to this row instead of starting the tool.
				if (message.stopReason === "aborted" || message.stopReason === "error") continue;
				// Renderer definitions are fixed at construction. Let Pi construct the
				// correct one at execution_start instead of painting stale arguments.
				pending.delete(block.id);
				host.chatContainer.removeChild(component);
				toolViews.delete(slot.key);
			} else if (Reflect.get(component, "args") !== block.arguments) {
				component.updateArgs(block.arguments);
			}
		}
	}

	const disposeEvent = wrapMethod<ChatHost, [AgentSessionEvent], Promise<void>>(
		prototype,
		"handleEvent",
		function (next, event) {
			if (event.type === "agent_settled" || event.type === "agent_start") displaced.clear();
			if (event.type === "message_update" && event.message.role === "assistant") {
				for (const block of event.message.content) {
					if (block.type === "toolCall") separatePending(this, block.id);
				}
			} else if (event.type === "tool_execution_start" && !event.parentToolCallId) {
				separatePending(this, event.toolCallId);
			} else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
				const id = event.toolCallId;
				const finished = event.type === "tool_execution_end";
				const key = event.parentToolCallId ? undefined : finished ? endedKey(id) : executingKey(id, event.args);
				const pending = this.pendingTools;
				const current = pending?.get(id);
				const owner = current && rendererKey(Reflect.get(current, "rendererState"));
				if (pending && ((key !== undefined && displaced.has(key)) || (owner !== undefined && owner !== key))) {
					// Pi consumes the pending row synchronously, deleting it on end.
					// Never let that deletion or the result reach a newer streamed row.
					const previous = key === undefined ? undefined : displaced.get(key);
					if (previous) pending.set(id, previous);
					else pending.delete(id);
					try {
						return next(event);
					} finally {
						if (current) pending.set(id, current);
						else pending.delete(id);
						if (finished && key !== undefined) displaced.delete(key);
					}
				}
			}
			if (event.type === "message_end" && event.message.role === "assistant") {
				finishStreamTools(this, event.message);
			}
			// A SessionManager append also runs on Pi's boundary-preview clone. Claim
			// only actual UI events, and leave already replayed entries to the rebuild.
			if (event.type === "entry_appended" && !this.entriesRenderedByBoundaryCompaction.has(event.entry.id)) {
				const entry = event.entry;
				if (entry.type === "custom" && !isArchiveOnly(this.session, entry.customType)) {
					observeCustomEntry(entry);
				}
			}
			return next(event);
		},
	);
	// Pi flushes triggerTurn:false messages directly to UI subscribers, bypassing
	// extension message_start. Boundary drafts also arrive here as new objects.
	// Replays have IDs and have already been classified against the full history.
	const disposeMessage = wrapMethod<ChatHost, [ChatMessage, { messageId?: string }?], void>(
		prototype,
		"addMessageToChat",
		function (next, message, options) {
			if (message.role === "assistant") stageReplayTools(getMessageState(message));
			if (message.role === "custom" && message.display && !options?.messageId && !observeCustomMessage(message)) {
				sealActiveGroup();
				completeProcessFolds();
			}
			next(message, options);
		},
	);
	const disposeAdd = wrapMethod<ChatHost, [CustomEntry], void>(prototype, "addCustomEntryToChat", function (next, entry) {
		const record = customEntryClaims.get(entry.id);
		if (!record) return next(entry);
		const before = new Set(this.chatContainer.children);
		next(entry);
		const component = this.chatContainer.children.find((child) => !before.has(child)) as EntryComponent | undefined;
		if (!component) return;

		const { render, handleMouse } = component;
		suppressed.set(entry.id, { component, render });
		record.view = {
			render: (width) => render.call(component, width),
			handleMouse: (event) => handleMouse?.call(component, event),
			invalidate: () => component.invalidate(),
			setExpanded: (value) => component.setExpanded(value),
		};
		cards.set(record.view, component);
		component.render = () => [];
		queueMicrotask(() => record.refresh?.());
	});
	const dispose = () => {
		if (patches[patchSlot] !== dispose) return;
		disposeAdd();
		disposeMessage();
		disposeEvent();
		for (const { component, render } of suppressed.values()) component.render = render;
		resetEntryCapture();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
