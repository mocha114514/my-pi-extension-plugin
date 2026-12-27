import type { StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	registerMediaDeclaration, usesNativeVideo, type MediaAccess, type MediaMode, type PhysicalModel,
} from "../../shared/media/access.ts";
import { getAudioAdapter } from "../adapters/index.ts";
import type { MediaRules } from "../config.ts";
import { isolateMedia, mediaExposure, mediaName, projectMedia, type Exposure } from "./projection.ts";

export function mediaMode(registry: ModelRegistry, rules: MediaRules, model: PhysicalModel): MediaMode {
	const audio = rules.enabled(model.provider, model.id) && !!getAudioAdapter(model.api);
	if (usesNativeVideo(registry, model)) return audio ? "audio-only" : "hidden";
	return audio ? "full" : "basic";
}

export function samePhysical(a: PhysicalModel, b: PhysicalModel): boolean {
	return a.api === b.api && a.provider === b.provider && a.id === b.id;
}

interface Session {
	manager: ExtensionContext["sessionManager"];
	id: string;
	registry: ModelRegistry;
	rules: MediaRules;
	canRoute: boolean;
}

interface Request {
	exposure?: Exposure;
	restore?: NonNullable<ReturnType<typeof isolateMedia>>["restore"];
	projected?: MediaAccess;
	reply?: { access: MediaAccess; calls: Map<string, string> };
	grants: Set<string>;
}

// A foreign provider bypasses the dispatcher. For virtual selections this
// check only decides whether to isolate the declaration, not who may use it.
function unavailableNative(session: Session, selected: PhysicalModel | undefined): boolean {
	if (!selected) return false;
	const { registry, canRoute } = session;
	const unavailable = (model: PhysicalModel) => usesNativeVideo(registry, model) &&
		(!canRoute || !!registry.getRegisteredNativeProvider(model.provider) ||
			!!registry.getRegisteredProviderConfig(model.provider));
	if (selected.api !== "pi-virtual") {
		return mediaMode(registry, session.rules, selected) === "hidden" || unavailable(selected);
	}
	return registry.getAll().some(model => unavailable(model) && registry.hasConfiguredAuth(model));
}

/** A nested Pi call is named after its issuing call followed by numeric path segments. */
function issued(calls: Map<string, string>, id: string, parent?: string): boolean {
	if (!parent) return calls.get(id) === mediaName;
	if (!id.startsWith(`${parent}/`)) return false;
	for (const root of calls.keys()) {
		if (id.startsWith(`${root}/`) && /^(?:\/\d+)+$/.test(id.slice(root.length)) &&
			(parent === root || parent.startsWith(`${root}/`))) return true;
	}
	return false;
}

export function installMediaPermissions(pi: ExtensionAPI) {
	let session: Session | undefined;
	// Requests in one agent run are sequential, but independent runs can overlap.
	// A new context supersedes only its own signal's snapshot, never a sibling's.
	const requests = new Map<AbortSignal | undefined, Request>();
	const active = () => pi.getActiveTools().includes(mediaName);
	let unpublish: (() => void) | undefined;
	const clear = () => {
		unpublish?.();
		unpublish = undefined;
		requests.clear();
		session = undefined;
	};
	const bind = (owner: Session) => {
		clear();
		session = owner;

		// Read the same live rules as project(), including any installed revocation.
		// A declaration query neither creates a request nor grants a tool call.
		const { manager, registry, rules, id } = owner;
		const header = manager.getHeader?.();
		if (!header || !owner.canRoute) return;
		const file = manager.getSessionFile();
		unpublish = registerMediaDeclaration(registry, (current, model) => {
			if (current !== manager || manager.getHeader() !== header || manager.getSessionId() !== id ||
				manager.getSessionFile() !== file || model.api === "pi-virtual" || !active()) return;
			return mediaMode(registry, rules, model);
		});
	};
	function owns(ctx: ExtensionContext): boolean {
		return !!session && ctx.sessionManager === session.manager && session.registry === ctx.modelRegistry &&
			session.id === ctx.sessionManager.getSessionId() && !ctx.signal?.aborted;
	}

	pi.on("context_with_system", ({ messages }, ctx) => {
		const signal = ctx.signal;
		const owner = session;
		const live = owner && owns(ctx);
		const exposure = live && active() ? mediaExposure(messages) : undefined;
		if (live && exposure && unavailableNative(owner, ctx.model)) {
			const held = owner.canRoute && ctx.model?.api === "pi-virtual" ? isolateMedia(messages, exposure) : undefined;
			requests.set(signal, { exposure: held && exposure, restore: held?.restore, grants: new Set() });
			return { messages: held?.messages ?? projectMedia(messages, undefined, "hidden") };
		}
		if (live) requests.set(signal, { exposure, grants: new Set() });
		// The executable schema is a superset. Even a provider that never reaches
		// the physical overlay must not see its audio argument or a disabled tool.
		const copy = projectMedia(messages, exposure, "basic");
		return copy === messages ? undefined : { messages: copy };
	});

	function hasIsolatedRequest(): boolean {
		for (const request of requests.values()) if (request.restore && !request.reply) return true;
		return false;
	}

	function project(model: PhysicalModel, context: TranscriptContext, original: StreamOptions | undefined) {
		const owner = session;
		if (!owner || !original?.onPayload || original.disableContinuation || original.signal?.aborted ||
			(!original.signal && original.sessionId === undefined) ||
			(original.sessionId !== undefined && original.sessionId !== owner.id) ||
			owner.manager.getSessionId() !== owner.id) return;
		const signal = original.signal;
		const request = requests.get(signal);
		if (!request || request.reply) return;
		const mode = mediaMode(owner.registry, owner.rules, model);
		if (mode === "basic" && !request.restore) return;
		const allowed = request.exposure && active() && mode !== "hidden";
		const source = request.restore && allowed ? request.restore(context.messages) : context.messages;
		const exposure = allowed && source && mediaExposure(source) === request.exposure ? request.exposure : undefined;
		const access: MediaAccess = {
			model: { api: model.api, provider: model.provider, id: model.id },
			mode: exposure ? mode : "hidden",
		};
		request.projected = access;
		const messages = projectMedia(source ?? context.messages, exposure, access.mode);
		return {
			access,
			context: messages === context.messages ? context : { ...context, messages },
			current: () => session === owner && owner.manager.getSessionId() === owner.id &&
				requests.get(signal) === request && request.projected === access && !request.reply &&
				!signal?.aborted && active() &&
				mediaMode(owner.registry, owner.rules, access.model) === access.mode,
		};
	}

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted" ||
			!session || !owns(ctx)) return;
		const request = requests.get(ctx.signal);
		if (!request?.exposure || request.reply || !active()) return;
		const model = { api: message.api, provider: message.provider, id: message.model };
		const projected = request.projected;
		if (request.restore && !projected) return;
		if (projected && !samePhysical(projected.model, model)) return;
		// No overlay is needed for ordinary video. An unprojected reply can never
		// acquire audio or bypass native priority by guessing a tool call.
		const access: MediaAccess = projected ?? { model, mode: "basic" };
		if (access.mode === "hidden" || !permitted(session, access)) return;
		const calls = new Map<string, string>();
		for (const block of message.content) {
			if (block.type === "toolCall") calls.set(block.id, block.name);
		}
		request.reply = { access, calls };
	});

	function permitted(owner: Session, access: MediaAccess): boolean {
		const mode = mediaMode(owner.registry, owner.rules, access.model);
		return mode === access.mode || (access.mode === "basic" && mode === "full");
	}

	const unavailable = "read_media is not available for this model or tool selection.";
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== mediaName) return;
		const request = requests.get(ctx.signal);
		const reply = request?.reply;
		if (!request || !reply || !session || !owns(ctx) || !active() || !permitted(session, reply.access) ||
			(request.exposure === "sample" && !event.parentToolCallId) ||
			!issued(reply.calls, event.toolCallId, event.parentToolCallId) ||
			(reply.access.mode === "basic" && Object.hasOwn(event.input, "audio"))) {
			return { block: true, reason: unavailable };
		}
		request.grants.add(event.toolCallId);
	});

	function requireAccess(toolCallId: string, ctx: ExtensionContext): MediaAccess {
		const request = requests.get(ctx.signal);
		const access = request?.reply?.access;
		if (!session || !owns(ctx) || !access || !request?.grants.has(toolCallId) || !active() ||
			!permitted(session, access)) throw new Error(unavailable);
		return access;
	}

	pi.on("agent_end", (_event, ctx) => { requests.delete(ctx.signal); });
	pi.on("model_select", () => { requests.clear(); });
	pi.on("session_tree", () => { requests.clear(); });
	pi.on("session_shutdown", clear);
	return { bind, clear, hasIsolatedRequest, project, requireAccess };
}

export type MediaPermissions = ReturnType<typeof installMediaPermissions>;
