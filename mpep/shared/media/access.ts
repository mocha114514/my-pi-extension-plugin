import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export type PhysicalModel = Readonly<Pick<Model<string>, "api" | "provider" | "id">>;
export type MediaMode = "hidden" | "basic" | "full" | "audio-only";

export interface MediaAccess {
	readonly model: PhysicalModel;
	readonly mode: MediaMode;
}

export type NativeVideoPolicy = (model: PhysicalModel) => boolean;

// Pi can import the two plugins with different module caches. Only the native
// policy crosses that boundary; call grants and audio stay with their owner.
const key = Symbol.for("mpep.media.native-video-policy.v1");
const shared = globalThis as typeof globalThis & {
	[key]?: WeakMap<ModelRegistry, { policy: NativeVideoPolicy }>;
};
const policies = shared[key] ??= new WeakMap();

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
