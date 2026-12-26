import * as ai from "@earendil-works/pi-ai";
import { responsesSource } from "./responses-source.ts";

type Prepare = typeof import("@earendil-works/pi-ai/api/openai-responses-shared").prepareResponsesPrompt;
type Stream = typeof import("@earendil-works/pi-ai/api/openai-responses").streamSimple;
type ResponsesSdk = { prepareResponsesPrompt: Prepare; streamSimple: Stream };

/** The disk encoder in a bundle is only a structural oracle. Pi 1.11 reads
 * these model fields for roles, modalities and historical tool IDs. Never
 * spread the actual model (headers, endpoint, provider settings) into it. */
function comparator(encode: Prepare): Prepare {
	return (model, context, providers, options) => {
		if (model.api !== "openai-responses") throw new Error("Unexpected Responses model");
		const { id, api, provider, input, reasoning, compat } = model as ai.Model<"openai-responses">;
		const shape = {
			id, api, provider, input: [...input], reasoning,
			compat: { supportsDeveloperRole: compat?.supportsDeveloperRole },
		};
		// The public encoder types its input as a complete model. Supply only
		// its read set and an independent copy of the already public projection.
		const projection = ai.normalizeContext({ messages: structuredClone(context.messages) });
		return encode(shape as ai.Model<"openai-responses">, projection, new Set(providers), {
			configurationUpdateEffort: options?.configurationUpdateEffort,
			supportsMidConvoSystemMessages: options?.supportsMidConvoSystemMessages,
			supportsAdditionalTools: options?.supportsAdditionalTools,
			supportsToolSearch: options?.supportsToolSearch,
			toolOptions: {
				supportsStrictMode: options?.toolOptions?.supportsStrictMode,
				supportsOpenAIGrammarTools: options?.toolOptions?.supportsOpenAIGrammarTools,
			},
		});
	};
}

function load(): ResponsesSdk | undefined {
	if (typeof ai.normalizeContext !== "function" || typeof ai.getCurrentTools !== "function") return;
	const source = responsesSource();
	if (!source) return;
	const { root } = source;
	if (root.normalizeContext === ai.normalizeContext && root.getCurrentTools === ai.getCurrentTools) {
		const { prepareResponsesPrompt } = source.shared();
		const { streamSimple } = source.responses();
		if (typeof prepareResponsesPrompt !== "function" || typeof streamSimple !== "function") return;
		return Object.freeze({ prepareResponsesPrompt, streamSimple });
	}

	// Only the verified bundle's virtual compatibility view may send. Its
	// named factory directly loads the Responses adapter, not global dispatch.
	const encode = source.bundleEncoder();
	const create = (ai as typeof import("@earendil-works/pi-ai/compat")).openAIResponsesApi;
	if (typeof encode !== "function" || typeof create !== "function") return;
	const sender = create();
	if (typeof sender.streamSimple !== "function") return;
	return Object.freeze({
		prepareResponsesPrompt: comparator(encode),
		streamSimple: sender.streamSimple.bind(sender),
	});
}

let cached: ResponsesSdk | null | undefined;

/** Resolve the pair only on first verification. Failure invalidates the
 * candidate via the existing evidence guard, never the main request. */
export function responsesSdk(): ResponsesSdk {
	if (cached === undefined) {
		try { cached = load() ?? null; }
		catch { cached = null; }
	}
	if (!cached) throw new Error("Responses SDK unavailable");
	return cached;
}

export const prepareResponsesPrompt: Prepare = (...args) => responsesSdk().prepareResponsesPrompt(...args);
export const streamSimple: Stream = (...args) => responsesSdk().streamSimple(...args);
