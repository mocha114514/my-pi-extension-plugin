import type { Provider } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { isReviewedModelCatalogVersion } from "../shared/model-catalog-compat.ts";
import { createModelRulesReader, type ModelFlagRules } from "../shared/model-flags.ts";

export type MediaRules = ModelFlagRules;

// Only an explicit model-level opt-in counts. The shared reader handles
// modelOverrides (including false) and provider-local model identities.
const reader = createModelRulesReader<MediaRules>("media reader rules", read => read("media-reader", "audio"));

export const emptyMediaRules = reader.empty;
export const parseMediaRules = reader.parse;
export const loadMediaRules = reader.load;

// Only the model-level fields of Pi's *loaded* models.json are relevant. The
// public, composed model omits extension fields even when audio is enabled.
interface AudioEntry {
	"media-reader"?: { audio?: unknown };
}

interface LoadedProvider {
	models?: (AudioEntry & { id: string; type?: string })[];
	modelOverrides?: Record<string, AudioEntry>;
}

function explicitlyDisabled(config: LoadedProvider, id: string): boolean {
	const override = config.modelOverrides?.[id]?.["media-reader"]?.audio;
	if (override !== undefined) return override === false;

	// Ignore non-chat siblings and require agreement across duplicate chat definitions.
	const entries = config.models?.filter(model => model.id === id && (model.type ?? "chat") === "chat");
	return !!entries?.length && entries.every(model => model["media-reader"]?.audio === false);
}

interface CatalogRuntime {
	config: {
		getError(): string | undefined;
		getProvider(provider: string): LoadedProvider | undefined;
	};
	compositionErrors: ReadonlyMap<string, unknown>;
}

/** Pi replaces config even for a refresh scoped to a different provider.
 * Observe the synchronous installation of the physical provider instead. The
 * snapshot alone is neither evidence of installation nor a source of grants.
 */
export function bindMediaRules(ctx: ExtensionContext, path: string, ceiling: MediaRules) {
	const unchanged = { rules: ceiling, dispose: undefined };
	if (ctx.mode !== "tui" || !isReviewedModelCatalogVersion(VERSION) || !ceiling.providers.size) return unchanged;

	const runtime: unknown = Reflect.get(ctx.modelRegistry, "runtime");
	if (!runtime || typeof runtime !== "object" || Reflect.get(runtime, "modelsPath") !== path ||
		typeof Reflect.get(runtime, "recomposeProvider") !== "function" ||
		!(Reflect.get(runtime, "compositionErrors") instanceof Map)) return unchanged;
	const catalog = runtime as CatalogRuntime;
	if (typeof catalog.config?.getProvider !== "function" || typeof catalog.config.getError !== "function") return unchanged;

	// A /reload can load fresh strict rules before Pi replaces its old catalog.
	// Never pin that snapshot, or let recomposition with it undo the new binding.
	const initial = new WeakSet([catalog.config]);
	const revoked = new Map<string, Set<string>>();
	const dispose = wrapMethod<object, [string], Provider | undefined>(runtime, "recomposeProvider", (next, provider) => {
		const physical = next(provider);
		const { config } = catalog;
		if (!physical || physical.id !== provider || !ceiling.providers.has(provider) || initial.has(config) ||
			config.getError() || catalog.compositionErrors.has(provider)) return physical;

		const loaded = config.getProvider(provider);
		if (!loaded) return physical;
		const ids = revoked.get(provider) ?? new Set<string>();
		for (const model of physical.getModels()) {
			if (model.provider === provider && ceiling.enabled(provider, model.id) && explicitlyDisabled(loaded, model.id)) {
				ids.add(model.id);
			}
		}
		if (ids.size) revoked.set(provider, ids);
		return physical;
	});

	// All declaration, execution and late payload checks share this predicate.
	// Only a new strict session binding may grant or restore audio access.
	const rules: MediaRules = {
		providers: ceiling.providers,
		enabled: (provider, id) => ceiling.enabled(provider, id) && !revoked.get(provider)?.has(id),
	};
	return { rules, dispose };
}
