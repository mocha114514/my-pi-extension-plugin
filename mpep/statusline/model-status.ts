import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { t } from "../shared/i18n/index.ts";

type Selection = NonNullable<ExtensionContext["model"]>;
type StatusContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager" | "getContextUsage">;
type Route = { provider: string; id: string; api: string; thinkingLevel: string };

/**
 * A virtual selection is recorded as model_change, but its successful assistant
 * messages name the physical request model. Only use projected replies after
 * that selection: neither a previous branch nor a provider's responseModel
 * alias establishes where this particular virtual selection routed.
 */
function lastRoute(ctx: StatusContext, selected: Selection): Route | undefined {
	const branch = ctx.sessionManager.getBranch();
	const change = branch.findLastIndex(entry => entry.type === "model_change");
	const entry = branch[change];
	if (entry?.type !== "model_change" || entry.provider !== selected.provider || entry.modelId !== selected.id) return;
	const projected = ctx.sessionManager.buildSessionProjection().entries;
	const latest = projected.findLast(({ messages }) => messages.some(message =>
		message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted",
	));
	if (!latest || branch.findLastIndex(item => item.id === latest.sourceEntry.id) <= change) return;
	const message = latest.messages.findLast(message => message.role === "assistant");
	if (
		!message || message.api === "pi-virtual" || !message.thinkingLevel ||
		!(message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse") ||
		(message.provider === selected.provider && message.model === selected.id)
	) return;
	return { provider: message.provider, id: message.model, api: message.api, thinkingLevel: message.thinkingLevel };
}

/** The dock and footer render independently, often many times for one leaf. */
export function createModelStatusCache() {
	let cached: {
		session: StatusContext["sessionManager"];
		sessionId: string;
		leaf: SessionEntry | undefined;
		selected: StatusContext["model"];
		window: number | undefined;
		candidate: Route | undefined;
		route: Route | undefined;
		routedWindow: number | undefined;
		context: ReturnType<StatusContext["getContextUsage"]>;
	} | undefined;
	return {
		invalidate() { cached = undefined; },
		read(ctx: StatusContext) {
			const session = ctx.sessionManager;
			const sessionId = session.getSessionId();
			const leaf = session.getLeafEntry();
			const selected = ctx.model;
			const window = selected?.contextWindow;
			const prior = cached?.session === session && cached.sessionId === sessionId && cached.leaf === leaf &&
				cached.selected === selected && cached.window === window ? cached : undefined;
			const candidate = prior ? prior.candidate : selected?.api === "pi-virtual" ? lastRoute(ctx, selected) : undefined;
			// A catalog refresh can remove or resize a physical model without moving the leaf.
			const physical = candidate && ctx.modelRegistry.find(candidate.provider, candidate.id);
			const route = candidate && physical?.api === candidate.api && physical.provider === candidate.provider &&
				physical.id === candidate.id ? candidate : undefined;
			const routedWindow = route ? physical?.contextWindow : undefined;
			if (prior && prior.route === route && prior.routedWindow === routedWindow) return prior;
			cached = { session, sessionId, leaf, selected, window, candidate, route, routedWindow, context: ctx.getContextUsage() };
			return cached;
		},
	};
}

/** Keep the regular selection intact when the complete route will not fit. */
export function formatModelStatus(
	model: Selection | undefined,
	thinking: string | undefined,
	multipleProviders: boolean,
	route: Route | undefined,
	width: number,
): string {
	if (width <= 0) return "";
	const clean = (text: string) => text.replace(/[\r\n\t]/g, " ");
	const level = (value: string) => value === "off" ? t("status.thinkingOff") : value;
	let label = model?.id || t("status.noModel");
	if (model?.reasoning || route) label += ` • ${level(thinking || "off")}`;
	if (model && (multipleProviders || (route && route.provider !== model.provider))) {
		label = `(${model.provider}) ${label}`;
	}
	if (route) {
		const provider = route.provider !== model?.provider ? `(${route.provider}) ` : "";
		const both = clean(`${label} → ${provider}${route.id} • ${level(route.thinkingLevel)}`);
		if (visibleWidth(both) <= width) return both;
		return formatModelStatus(model, thinking, multipleProviders, undefined, width);
	}
	return truncateToWidth(clean(label), width, "...".slice(0, width));
}
