// Model layer for /m-export: the current session branch becomes a list of blocks that mirror
// the terminal's disclosure rules (see vb-doc/mpep/export/usage.md).
//
// Pure functions only: nothing here touches the live TUI, the fold state or the Pi prototypes.
import type { AssistantMessage, NestedToolCalls } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type ExportMode = "share" | "archive";
type ContextEdit = "omitted" | "replaced";

export interface ExportToolResult {
	name: string;
	output: string;
	isError: boolean;
	context?: ContextEdit;
	nestedCalls?: NestedToolCalls;
}

interface ToolItem extends ExportToolResult {
	kind: "tool";
	/** One-line argument digest, mirroring the terminal's tool rows. */
	preview: string;
	args: string;
	pending: boolean;
}

/** Reasoning / text / tool row inside a run, i.e. what a collapsed run hides. */
export type ExportItem =
	| { kind: "thinking"; text: string }
	| { kind: "text"; text: string }
	| ToolItem;

export interface ExportToolCount {
	name: string;
	count: number;
}

export interface ExportRunBlock {
	kind: "run";
	id: string;
	context?: ContextEdit;
	/** Hidden while the disclosure is collapsed. */
	items: ExportItem[];
	/** Trailing answer kept outside the disclosure, same rule as the terminal. */
	answer: string[];
	/** Stop notice (error / abort / length) kept visible, same rule as the terminal. */
	notice?: string;
	/** Holds the tail Pi kept verbatim after a compaction. */
	kept: boolean;
	tools: ExportToolCount[];
	thinking: number;
	/** False for a direct answer with no preceding work. */
	foldable: boolean;
}

export interface ExportUserBlock {
	kind: "user";
	id: string;
	context?: ContextEdit;
	text: string;
	timestamp: string;
	/** A Bash entry is still a user turn, but its transcript is literal even on success. */
	bash?: {
		exitCode?: number;
		cancelled: boolean;
		truncated: boolean;
	};
}

export interface ExportCompactionBlock {
	kind: "compaction";
	id: string;
	tokensBefore: number;
	summary: string;
	timestamp: string;
}

export interface ExportBranchSummaryBlock {
	kind: "branchSummary";
	id: string;
	summary: string;
	timestamp: string;
}

export interface ExportCustomBlock {
	kind: "custom";
	id: string;
	context?: ContextEdit;
	customType: string;
	text: string;
	timestamp: string;
	/** Internal state and non-displayed custom messages are archive-only. */
	hiddenInTerminal: boolean;
}

export type ExportBlock =
	| ExportRunBlock
	| ExportUserBlock
	| ExportCompactionBlock
	| ExportBranchSummaryBlock
	| ExportCustomBlock
	| (ExportToolResult & { kind: "unmatched"; id: string });

export interface ExportStats {
	messages: number;
	tools: number;
	thinking: number;
	compactions: number;
	models: string[];
	tokens: number;
	cost: number;
	from?: string;
	to?: string;
}

export interface ExportModel {
	blocks: ExportBlock[];
	stats: ExportStats;
	/** Complete ordered branch, never populated for a share. */
	archive?: string;
}

interface UsageComponents {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

interface UsageLike extends UsageComponents {
	cost?: UsageComponents & { total?: number };
}

interface RunDraft {
	block: ExportRunBlock;
	firstEntry: number;
	lastEntry: number;
	/** Last assistant message seen in the run: decides the answer split and the stop notice. */
	lastAssistant?: AssistantMessage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Text of a content payload: a plain string or text/image blocks. */
function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (isRecord(block) && block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

/** Pretty JSON for stored payloads; never throws on exotic values. */
function stringifyArgs(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/** One-line argument digest for the collapsed tool row. */
function previewArgs(args: unknown): string {
	if (!isRecord(args)) return typeof args === "string" ? args : "";
	const parts: string[] = [];
	for (const [key, value] of Object.entries(args)) {
		const text =
			typeof value === "string"
				? value
				: typeof value === "number" || typeof value === "boolean"
					? String(value)
					: value === null
						? "null"
						: Array.isArray(value)
							? `[${value.length}]`
							: "{...}";
		parts.push(`${key}=${text.replace(/\s+/g, " ")}`);
		if (parts.join(" ").length > 70) break;
	}
	const joined = parts.join(" ");
	return joined.length > 90 ? `${joined.slice(0, 90)}...` : joined;
}

function sumComponents(usage: UsageComponents): number {
	return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function addUsage(stats: ExportStats, value: unknown): void {
	if (!isRecord(value)) return;
	const usage: UsageLike = value;
	// Reasoning, image output and 1h cache writes are already included in these buckets.
	stats.tokens += sumComponents(usage);
	const cost = usage.cost;
	if (cost) stats.cost += cost.total ?? sumComponents(cost);
}

/** Clock time for headers; empty when the session has no usable timestamp. */
export function timestampText(timestamp: string | undefined): string {
	if (!timestamp) return "";
	const parsed = Date.parse(timestamp);
	if (Number.isNaN(parsed)) return "";
	const date = new Date(parsed);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Mirror of the terminal rule: only a clean stop keeps its trailing text outside the fold. */
function trailingAnswers(content: readonly unknown[]): string[] {
	const answers: string[] = [];
	for (let index = content.length - 1; index >= 0; index--) {
		const block = content[index];
		if (!isRecord(block)) break;
		// Ignore only blank blocks omitted from the run's visible items. Real
		// thinking, calls and unknown blocks still end the answer suffix.
		if (block.type === "thinking" && typeof block.thinking === "string" && !block.thinking.trim()) continue;
		if (block.type !== "text" || typeof block.text !== "string") break;
		// Test visibility without stripping indentation or line breaks from code.
		if (block.text.trim()) answers.push(block.text);
	}
	return answers.reverse();
}

function stopNotice(message: AssistantMessage): string | undefined {
	const reason = message.stopReason;
	if (reason !== "error" && reason !== "aborted" && reason !== "length") return undefined;
	const error = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
	if (error) return error;
	if (reason === "aborted") return "Aborted";
	if (reason === "length") return "Stopped at the output length limit";
	return "Error";
}

function toolCounts(items: readonly ExportItem[]): ExportToolCount[] {
	const counts: ExportToolCount[] = [];
	for (const item of items) {
		if (item.kind !== "tool") continue;
		const existing = counts.find((count) => count.name === item.name);
		if (existing) existing.count += 1;
		else counts.push({ name: item.name, count: 1 });
	}
	return counts;
}

/**
 * Turn the active branch's session entries into export blocks.
 *
 * A "run" is the same unit the terminal folds: consecutive assistant/toolResult messages
 * between user-like, compaction or summary boundaries. Runs overlapping a compaction's kept
 * range (from `firstKeptEntryId` up to, but not including, the compaction) carry the "kept" tag.
 */
export function collectSession(entries: readonly SessionEntry[], mode: ExportMode): ExportModel {
	const blocks: ExportBlock[] = [];
	/** Runs that made it into the transcript: needed to tag the compaction-kept tail. */
	const emitted: RunDraft[] = [];
	// IDs can be reused. Only earlier calls from the current assistant message
	// are eligible, even when several messages share a single visual fold.
	const pending = new Map<string, ToolItem[]>();
	const archive = mode === "archive";
	const stats: ExportStats = { messages: 0, tools: 0, thinking: 0, compactions: 0, models: [], tokens: 0, cost: 0 };
	let draft: RunDraft | undefined;

	const entryIndex = new Map<string, number>();
	const edits = new Map<string, ContextEdit>();
	for (const [index, entry] of entries.entries()) {
		entryIndex.set(entry.id, index);
		// Context edits are append-only. Annotate the original, not the replacement.
		if (archive && entry.type === "context_edit") {
			edits.set(entry.targetId, entry.replacement === null ? "omitted" : "replaced");
		}
	}

	const flush = () => {
		const current = draft;
		draft = undefined;
		if (!current) return;
		const last = current.lastAssistant;
		if (last) {
			const content = Array.isArray(last.content) ? last.content : [];
			if (last.stopReason === "stop") {
				const answers = trailingAnswers(content);
				// Popping the same number of trailing text items keeps body/answer split in sync.
				if (answers.length > 0 && current.block.items.length >= answers.length) {
					const tail = current.block.items.slice(-answers.length);
					if (tail.every((item) => item.kind === "text")) {
						current.block.items = current.block.items.slice(0, -answers.length);
						current.block.answer = answers;
					}
				}
			}
			current.block.notice = stopNotice(last);
		}
		current.block.tools = toolCounts(current.block.items);
		current.block.thinking = current.block.items.filter((item) => item.kind === "thinking").length;
		current.block.foldable = current.block.items.length > 0;
		if (current.block.foldable || current.block.answer.length > 0 || current.block.notice) {
			blocks.push(current.block);
			emitted.push(current);
		}
	};

	// Filter before flushing so private state neither leaks into share HTML nor
	// splits a visible run. Only the displayed content belongs in the timeline.
	const addCustom = (
		entry: SessionEntry,
		message: { display: boolean; customType: string; content: unknown },
	) => {
		const hiddenInTerminal = message.display !== true;
		if (hiddenInTerminal && !archive) return;
		flush();
		blocks.push({
			kind: "custom",
			id: entry.id,
			customType: message.customType,
			text: textOfContent(message.content),
			timestamp: entry.timestamp,
			hiddenInTerminal,
			context: edits.get(entry.id),
		});
	};

	for (const [index, entry] of entries.entries()) {
		const context = edits.get(entry.id);
		switch (entry.type) {
			case "message": {
				const message = entry.message;
				if (!message) break;
				if (message.role === "assistant") {
					pending.clear();
					// An edit targets a single response, not its neighboring responses.
					if (context || draft?.block.context) flush();
					draft ??= {
						block: {
							kind: "run", id: entry.id, context, items: [], answer: [],
							kept: false, tools: [], thinking: 0, foldable: false,
						},
						firstEntry: index,
						lastEntry: index,
					};
					const content = Array.isArray(message.content) ? message.content : [];
					for (const block of content) {
						if (!isRecord(block)) continue;
						if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
							draft.block.items.push({ kind: "thinking", text: block.thinking });
							stats.thinking += 1;
						} else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
							draft.block.items.push({ kind: "text", text: block.text });
						} else if (block.type === "toolCall" && typeof block.id === "string") {
							const item: ToolItem = {
								kind: "tool",
								name: typeof block.name === "string" ? block.name : "tool",
								preview: previewArgs(block.arguments),
								args: stringifyArgs(block.arguments),
								output: "",
								isError: false,
								pending: true,
							};
							draft.block.items.push(item);
							const queue = pending.get(block.id) ?? [];
							queue.push(item);
							pending.set(block.id, queue);
							stats.tools += 1;
						}
					}
					draft.lastAssistant = message;
					draft.lastEntry = index;
					stats.messages += 1;
					addUsage(stats, message.usage);
					const model =
						typeof message.responseModel === "string"
							? message.responseModel
							: typeof message.model === "string"
								? message.model
								: "";
					if (model && !stats.models.includes(model)) stats.models.push(model);
					if (typeof entry.timestamp === "string") {
						stats.from ??= entry.timestamp;
						stats.to = entry.timestamp;
					}
					break;
				}
				if (message.role === "toolResult") {
					// Pi already includes nested usage in the parent result.
					addUsage(stats, message.usage);
					const result: ExportToolResult = {
						name: message.toolName,
						output: textOfContent(message.content),
						isError: message.isError === true,
						context,
					};
					if (archive && message.nestedCalls) result.nestedCalls = message.nestedCalls;
					const queue = pending.get(message.toolCallId);
					const match = queue?.findIndex(item => item.name === message.toolName) ?? -1;
					if (queue && match >= 0) {
						const [item] = queue.splice(match, 1);
						Object.assign(item, result, { pending: false });
						if (draft) draft.lastEntry = index;
					} else {
						// Keep the output where it arrived; never invent a call or borrow a future one.
						flush();
						blocks.push({ kind: "unmatched", id: entry.id, ...result });
					}
					break;
				}
				if (message.role === "custom") {
					addCustom(entry, message);
					break;
				}
				if (message.role === "branchSummary" || message.role === "compactionSummary") {
					pending.clear();
					flush();
					const summary = { id: entry.id, summary: message.summary, timestamp: entry.timestamp };
					if (message.role === "branchSummary") {
						blocks.push({ kind: "branchSummary", ...summary });
					} else {
						blocks.push({ kind: "compaction", tokensBefore: message.tokensBefore, ...summary });
						stats.compactions += 1;
					}
					break;
				}
				// System updates and unrecognized extension roles are not user messages.
				if (message.role !== "user" && message.role !== "bashExecution") break;
				pending.clear();
				flush();
				const bash = message.role === "bashExecution";
				const text = bash
					? [`$ ${message.command ?? ""}`, textOfContent(message.output)].filter(Boolean).join("\n")
					: textOfContent(message.content);
				if (!bash && !text.trim()) break;

				const block: ExportUserBlock = {
					kind: "user", id: entry.id, text, timestamp: entry.timestamp,
					context: archive && bash && message.excludeFromContext ? "omitted" : context,
				};
				if (bash) {
					// Only project explicit status fields, never the full-output path or save error.
					const { exitCode, cancelled, truncated } = message;
					block.bash = {
						exitCode: Number.isInteger(exitCode) && exitCode !== 0 ? exitCode : undefined,
						cancelled: cancelled === true,
						truncated: truncated === true,
					};
				}
				blocks.push(block);
				stats.messages += 1;
				break;
			}
			case "usage": {
				addUsage(stats, entry.usage);
				break;
			}
			case "compaction": {
				pending.clear();
				flush();
				addUsage(stats, entry.usage);
				// A compaction pointing to itself kept no earlier entries.
				const keptStart = entryIndex.get(entry.firstKeptEntryId);
				if (keptStart !== undefined && keptStart < index) {
					for (const run of emitted) {
						if (run.lastEntry >= keptStart && run.firstEntry < index) run.block.kept = true;
					}
				}
				blocks.push({
					kind: "compaction",
					id: entry.id,
					tokensBefore: entry.tokensBefore,
					summary: entry.summary,
					timestamp: entry.timestamp,
				});
				stats.compactions += 1;
				break;
			}
			case "branch_summary": {
				pending.clear();
				flush();
				addUsage(stats, entry.usage);
				blocks.push({ kind: "branchSummary", id: entry.id, summary: entry.summary, timestamp: entry.timestamp });
				break;
			}
			case "custom": {
				if (!archive) break;
				flush();
				blocks.push({
					kind: "custom",
					id: entry.id,
					customType: entry.customType,
					text: stringifyArgs(entry.data),
					timestamp: entry.timestamp,
					hiddenInTerminal: true,
				});
				break;
			}
			case "custom_message":
				addCustom(entry, entry);
				break;
			default:
				// model_change / thinking_level_change / label / session_info carry no transcript text.
				break;
		}
	}
	flush();

	return archive ? { blocks, stats, archive: JSON.stringify(entries, null, 2) } : { blocks, stats };
}
