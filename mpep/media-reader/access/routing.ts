import type { Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installRequestOverlay, type RequestOverlay } from "../../shared/request-overlay.ts";
import type { ToolAudioPlan, ToolAudioStore } from "../../shared/tool-audio.ts";
import { applyGenerateContentAudio, captureGenerateContentAudio } from "../adapters/google.ts";
import { getAudioAdapter } from "../adapters/index.ts";
import type { MediaRules } from "../config.ts";
import { mediaMode, samePhysical, type MediaPermissions } from "./permissions.ts";

/** A plan includes empty slots so a converter can match parallel calls in order. */
function hasAudio(plan: ToolAudioPlan): boolean {
	return plan.some(batch => batch.some(slot => slot.clips.length > 0));
}

export function installMediaRouting(
	ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">,
	rules: MediaRules,
	permissions: MediaPermissions,
	audio: Pick<ToolAudioStore, "hasClips" | "plan">,
): () => void {
	const { modelRegistry: registry, sessionManager: manager } = ctx;
	const id = manager.getSessionId();
	let live = true;
	const overlay: RequestOverlay = {
		// Basic routes only need projection when a virtual request held back its declaration.
		matches: model => live && model.api !== "pi-virtual" &&
			(mediaMode(registry, rules, model) !== "basic" || permissions.hasIsolatedRequest()),
		apply<T extends StreamOptions>(
			model: Model<string>, context: TranscriptContext, options: T | undefined, original: T | undefined,
		) {
			if (!live || !options?.onPayload || options.disableContinuation) return { context, options };
			const route = permissions.project(model, context, original);
			if (!route) return { context, options };
			const { access } = route;
			context = route.context;
			if (access.mode !== "full" && access.mode !== "audio-only") return { context, options };

			// Keep the projected declaration even when there is no audio to replay.
			if (!audio.hasClips()) return { context, options };
			const adapter = getAudioAdapter(access.model.api);
			if (!adapter) return { context, options };
			const plan = audio.plan(context, access);
			if (!hasAudio(plan)) return { context, options };

			// Native continuation owns its baseline. Decorate only the finalized
			// payload; never store the converted request in its replay history.
			const previous = options.onPayload;
			const onPayload: NonNullable<StreamOptions["onPayload"]> = async (payload, requested) => {
				const decorate = adapter === applyGenerateContentAudio ? captureGenerateContentAudio(payload) : adapter;
				const replacement = await previous(payload, requested);
				const finalized = replacement === undefined ? payload : replacement;
				if (!live || !requested || !samePhysical(access.model, requested) ||
					options.signal?.aborted || !route.current()) return finalized;
				return decorate(finalized, plan);
			};
			return { context, options: { ...options, onPayload } };
		},
	};

	let detach: (() => void) | undefined;
	try {
		detach = installRequestOverlay(registry, overlay);
	} catch {
		// An incompatible runtime cannot safely project audio. Keep the ordinary
		// video path and enforce native exclusions at the context and call hooks.
	}
	permissions.bind({ manager, id, registry, rules, canRoute: !!detach });
	return () => {
		if (!live) return;
		live = false;
		detach?.();
		permissions.clear();
	};
}
