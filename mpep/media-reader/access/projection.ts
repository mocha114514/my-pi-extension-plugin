import { getCurrentTools, type Message, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import type { MediaMode } from "../../shared/media/access.ts";
import { getMediaDeclaration } from "../tool/definition.ts";

export const mediaName = "read_media";

// A direct tool may be exposed only through Pi's generated Codemode sample.
// Never replace a mention in a user prompt, another sample or an ordinary result.
const sample = /^### `read_media`\r?\n(?:(?!^### `)[\s\S])*?^codemode tool declaration:\r?\n```ts\r?\ndeclare const tools: \{ read_media\(args: [\s\S]*?(\): Promise<[\s\S]*?^```$)/m;

type Messages = ContextWithSystemEvent["messages"];
export type Exposure = "direct" | "sample";

/** Respect the last section update and both sides of all tool deltas. */
export function mediaExposure(messages: Messages): Exposure | undefined {
	const current = getCurrentTools(messages);
	const declared = current.some(tool => tool.name === mediaName);
	const last = messages.findLast(message => message.role === "system" && message.sections?.codemode !== undefined);
	if (last?.role === "system" && sample.test(last.sections?.codemode ?? "")) {
		// In only mode Pi may already have omitted the direct declaration. A stale
		// sample is not authority to undo an explicit tool removal.
		if (!declared && (!current.some(tool => tool.name === "codemode") || messages.some(message =>
			message.role === "system" && message.toolsRemoved?.some(tool => tool.name === mediaName)))) return;
		return "sample";
	}
	return declared ? "direct" : undefined;
}

/** Isolate the current declaration until a trusted physical route is known.
 * Only an anonymous marker travels with Pi's request copy. It survives system
 * message spreads, but neither the declaration nor the sample goes on the wire.
 */
export function isolateMedia(messages: Messages, exposure: Exposure) {
	const index = messages.findLastIndex(message => message.role === "system" && (exposure === "direct"
		? message.toolsAdded?.some(tool => tool.name === mediaName)
		: message.sections?.codemode !== undefined));
	const source = messages[index];
	if (source?.role !== "system") return;
	const direct = exposure === "direct" && source.toolsAdded?.findLast(tool => tool.name === mediaName);
	const block = exposure === "sample" && source.sections?.codemode?.match(sample)?.[0];
	if (!direct && !block) return;

	const marker = Symbol();
	const copy = projectMedia(messages, undefined, "hidden");
	const marked = { ...copy[index], [marker]: true };
	copy[index] = marked;

	function restore(current: Message[]): Message[] | undefined {
		const slot = current.findIndex(message => message.role === "system" && Object.hasOwn(message, marker));
		const target = current[slot];
		if (target?.role !== "system" || current.some(message => message.role === "system" &&
			message.toolsRemoved?.some(tool => tool.name === mediaName))) return;
		const next = { ...target };
		Reflect.deleteProperty(next, marker);
		if (direct) {
			next.toolsAdded = [...(target.toolsAdded ?? []), direct];
		} else {
			// A newer Codemode section supersedes this sample. Never turn it into a direct tool.
			if (target.sections?.codemode === undefined || current.slice(slot + 1).some(message =>
				message.role === "system" && message.sections?.codemode !== undefined)) return;
			const codemode = [target.sections.codemode, block].filter(Boolean).join("\n");
			next.sections = { ...target.sections, codemode };
		}
		return current.with(slot, next);
	}
	return { messages: copy, restore };
}

// Render only the small input vocabulary used by read_media. Retain Pi's own
// output type verbatim; the wire Tool carries no output schema.
interface Field {
	type?: string;
	items?: Field;
	properties?: Record<string, Field>;
	required?: string[];
}

function inputType(field: Field): string {
	if (field.type === "array" && field.items) return `${inputType(field.items)}[]`;
	if (field.properties) {
		const fields = Object.entries(field.properties).map(([name, child]) => {
			const optional = field.required?.includes(name) ? "" : "?";
			return `${name}${optional}: ${inputType(child)};`;
		});
		return `{ ${fields.join(" ")} }`;
	}
	return field.type === "integer" ? "number" : field.type ?? "unknown";
}

function sampleText(tool: Tool, output: string): string {
	return [
		"### `read_media`",
		tool.description,
		"",
		"codemode tool declaration:",
		"```ts",
		`declare const tools: { read_media(args: ${inputType(tool.parameters)}${output}`,
	].join("\n");
}

function projectMessage(message: SystemMessage, exposure: Exposure | undefined, tool?: Tool): SystemMessage {
	const { toolsAdded, toolsRemoved, sections } = message;
	const code = sections?.codemode;
	const text = code?.includes(mediaName)
		? code.replace(sample, (_match, output: string) => tool && exposure === "sample" ? sampleText(tool, output) : "")
		: code;
	const direct = exposure === "direct" && tool;
	const changeAdded = toolsAdded?.some(item => item.name === mediaName);
	const changeRemoved = !direct && toolsRemoved?.some(item => item.name === mediaName);
	if (!changeAdded && !changeRemoved && text === code) return message;

	const copy = { ...message };
	if (changeAdded) {
		const added = toolsAdded?.flatMap(item => {
			if (item.name !== mediaName) return [item];
			return direct ? [{ ...item, ...direct }] : [];
		});
		if (added?.length) copy.toolsAdded = added;
		else delete copy.toolsAdded;
	}
	if (changeRemoved) {
		const removed = toolsRemoved?.filter(item => item.name !== mediaName);
		if (removed?.length) copy.toolsRemoved = removed;
		else delete copy.toolsRemoved;
	}
	if (text !== code) copy.sections = { ...sections, codemode: text?.trim() ? text : null };
	return copy;
}

/** Only replace existing declarations. Never insert a tool or edit the persisted transcript. */
export function projectMedia<T extends Messages[number]>(
	messages: T[], exposure: Exposure | undefined, mode: MediaMode,
): T[] {
	const tool = exposure && mode !== "hidden" ? getMediaDeclaration(mode) : undefined;
	let changed = false;
	const projected = messages.map(message => {
		if (message.role !== "system") return message;
		const result = projectMessage(message, exposure, tool);
		if (result !== message) changed = true;
		return result as T;
	});
	return changed ? projected : messages;
}
