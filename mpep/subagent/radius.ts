import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../shared/i18n/index.ts";

// Pi 1.11 core/radius.ts. A matching string from an extension is NOT evidence.
export const PI_PAYG_WARNING = "Your Radius membership credits have been used up. This model is now using pay-as-you-go credits.";
const NOTICE = "mpep:radius-payg:v1:";
const KEY = Symbol.for("mpep.radius.rpc-relay.v1");
type Relays = WeakMap<ExtensionContext["sessionManager"], () => void>;
const carrier = globalThis as typeof globalThis & { [KEY]?: Relays };
const relays = carrier[KEY] ??= new WeakMap();

/** Called only after the current child transport accepts a private frame. A
 * managed intermediary forwards an event, never arbitrary text or model data. */
export function notifyRadiusPayg(ctx: ExtensionContext): void {
	const relay = relays.get(ctx.sessionManager);
	if (relay) relay();
	else if (ctx.hasUI) ctx.ui.notify(t("subagent.radiusPaygWarning"), "warning");
}

/** One counter per launch, retained across extension reloads and rebinds. */
export function radiusPublisher(token: string | undefined) {
	let sequence = 0;
	return (session: AgentSession, notify: (message: string) => void) => {
		if (!token) return;
		const send = () => notify(NOTICE + token + ":" + ++sequence);
		relays.set(session.sessionManager, send);
		observeRadius(session, send);
	};
}

/** Pi's SDK calls getUIContext().notify synchronously inside onResponse,
 * before after_provider_response. ExtensionContext.ui reads a different path.
 * Limit interception to that one synchronous stack, not the lifetime of a
 * stream or the async extension event. Never infer a charge from headers alone. */
function observeRadius(session: AgentSession, send: () => void): void {
	const agent = session.agent;
	const original = agent.onResponse;
	if (!original) return;
	let plan: { provider: string; id: string } | undefined;
	agent.onResponse = (response, model) => {
		if (response.status < 200 || response.status >= 300) return original.call(agent, response, model);
		const pool = model.api === "pi-messages" ? response.headers["x-radius-credit-pool"] : undefined;
		const previous = plan;
		plan = pool === "plan" ? { provider: model.provider, id: model.id } : undefined;
		if (pool !== "payg" || !previous || previous.provider !== model.provider || previous.id !== model.id) {
			return original.call(agent, response, model);
		}

		const runner = session.extensionRunner;
		const getUI = runner.getUIContext;
		const descriptor = Object.getOwnPropertyDescriptor(runner, "getUIContext");
		let active = true;
		let reported = false;
		runner.getUIContext = () => {
			const ui = getUI.call(runner);
			return {
				...ui,
				notify(message, type) {
					if (!active || message !== PI_PAYG_WARNING || type !== "warning") return ui.notify(message, type);
					if (reported) return;
					reported = true;
					send();
				},
			};
		};
		try { return original.call(agent, response, model); }
		finally {
			active = false;
			if (descriptor) Object.defineProperty(runner, "getUIContext", descriptor);
			else Reflect.deleteProperty(runner, "getUIContext");
		}
	};
}

/** Consume even stale or malformed private notices so they cannot become
 * worker activity, a wakeup, or part of a model-visible transcript. */
export class RadiusReceiver {
	private sequence = 0;
	constructor(private readonly token: string) {}

	receive(message: unknown, onWarning?: () => void): boolean {
		if (message === PI_PAYG_WARNING) return true;
		if (typeof message !== "string" || !message.startsWith(NOTICE)) return false;
		const prefix = NOTICE + this.token + ":";
		if (!message.startsWith(prefix)) return true;
		const suffix = message.slice(prefix.length);
		const sequence = Number(suffix);
		if (Number.isSafeInteger(sequence) && String(sequence) === suffix && sequence > this.sequence) {
			this.sequence = sequence;
			try { onWarning?.(); } catch { /* Closing UI cannot fail the RPC reader. */ }
		}
		return true;
	}
}
