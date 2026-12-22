import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type BillingContext = Pick<ExtensionContext, "sessionManager" | "model">;
interface Pool {
	session: BillingContext["sessionManager"];
	sessionId: string;
	provider: string;
	model: string;
	label: "(sub)" | "(payg)";
}

/**
 * Pi's after_provider_response exposes HTTP status and headers, but not the
 * request model. The next pi-messages stream start carries that identity.
 * Keep no headers, and detach the one-shot listener before high-volume deltas.
 * A missing or mismatched start cannot establish a new billing label.
 */
export function installRadiusBilling(pi: Pick<ExtensionAPI, "on">) {
	let latest: Pool | undefined;
	let unsubscribe: (() => void) | undefined;
	const cancel = () => {
		unsubscribe?.();
		unsubscribe = undefined;
	};
	const reset = () => {
		cancel();
		latest = undefined;
	};
	const matches = (pool: Pool, ctx: BillingContext) =>
		pool.session === ctx.sessionManager && pool.sessionId === ctx.sessionManager.getSessionId() &&
		ctx.model?.api === "pi-messages" && ctx.model.provider === pool.provider && ctx.model.id === pool.model;

	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("before_provider_request", cancel);
	pi.on("agent_end", cancel);
	// A selection change hides a different model's label, but does not itself
	// constitute a new HTTP response. Switching back can reveal the last pool.
	pi.on("model_select", cancel);
	pi.on("after_provider_response", ({ status, headers }, ctx) => {
		cancel();
		if (!(status >= 200 && status < 300)) return;
		// Every successful HTTP response supersedes the previous pool, including
		// BYOK and responses from other providers. Pi owns the overflow warning.
		latest = undefined;
		const pool = headers["x-radius-credit-pool"];
		const model = ctx.model;
		if (model?.api !== "pi-messages" || (pool !== "plan" && pool !== "payg")) return;
		const candidate: Pool = {
			session: ctx.sessionManager,
			sessionId: ctx.sessionManager.getSessionId(),
			provider: model.provider,
			model: model.id,
			label: pool === "plan" ? "(sub)" : "(payg)",
		};
		unsubscribe = pi.on("provider_stream_event", (event, current) => {
			cancel();
			if (
				event.api === "pi-messages" && event.provider === candidate.provider && event.model === candidate.model &&
				event.data && typeof event.data === "object" && "type" in event.data && event.data.type === "start" &&
				matches(candidate, current)
			) latest = candidate;
		});
	});
	return (ctx: BillingContext) => latest && matches(latest, ctx) ? latest.label : undefined;
}
