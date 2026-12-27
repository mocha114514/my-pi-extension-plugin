import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export type PhysicalModel = Readonly<Pick<Model<string>, "api" | "provider" | "id">>;
export type MediaMode = "hidden" | "basic" | "full" | "audio-only";

export interface MediaAccess {
	readonly model: PhysicalModel;
	readonly mode: MediaMode;
}

export type NativeVideoPolicy = (model: PhysicalModel) => boolean;

// Pi loads these plugins in separate module graphs. Share only policy and
// declaration queries; call grants and audio stay with their owner.
type DeclarationMode = (manager: object, model: PhysicalModel) => MediaMode | undefined;
const key = Symbol.for("mpep.media.native-video-policy.v1");
const declarationKey = Symbol.for("mpep.media.declaration-mode.v1");
const shared = globalThis as typeof globalThis & {
	[key]?: WeakMap<ModelRegistry, { policy: NativeVideoPolicy }>;
	[declarationKey]?: WeakMap<ModelRegistry, DeclarationMode>;
};
const policies = shared[key] ??= new WeakMap();
const declarations = shared[declarationKey] ??= new WeakMap();

export function registerMediaDeclaration(registry: ModelRegistry, read: DeclarationMode): () => void {
	declarations.set(registry, read);
	return () => {
		if (declarations.get(registry) === read) declarations.delete(registry);
	};
}

/** A missing binding is not evidence of an audio-disabled model. */
export function mediaDeclarationMode(registry: ModelRegistry, manager: object, model: PhysicalModel): MediaMode | undefined {
	return declarations.get(registry)?.(manager, model);
}

/** Publish priority, not bridge readiness: a failed native bridge must not grant generic video access. */
export function registerNativeVideoPolicy(registry: ModelRegistry, policy: NativeVideoPolicy): () => void {
	const entry = { policy };
	policies.set(registry, entry);
	return () => {
		// A late shutdown must not remove the next installation, even for the same callback.
		if (policies.get(registry) === entry) policies.delete(registry);
	};
}

export function usesNativeVideo(registry: ModelRegistry, model: PhysicalModel): boolean {
	return policies.get(registry)?.policy(model) === true;
}
