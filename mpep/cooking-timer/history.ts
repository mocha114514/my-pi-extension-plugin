import { parseSkillBlock, type CustomMessageEntry, type SessionEntry, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";

type UserMessage = Extract<SessionMessageEntry["message"], { role: "user" }>;
export type AssistantMessage = Extract<SessionMessageEntry["message"], { role: "assistant" }>;
type UserEntry = SessionMessageEntry & { message: UserMessage };
type AssistantEntry = SessionMessageEntry & { message: AssistantMessage };

export interface CookedTurn {
	start: UserEntry | CustomMessageEntry;
	assistant?: AssistantEntry;
}

type ReplyOutcome = "completed" | "failed" | "aborted";

function replyOutcome(message: AssistantMessage): ReplyOutcome | undefined {
	switch (message.stopReason) {
		// A partial tool call doesn't make a failed or cancelled response a tool step.
		case "error": return "failed";
		case "aborted": return "aborted";
		case "stop":
		case "length":
			// Unlike Pi's context projection, getBranch() can retain null or missing content.
			return (message.content ?? []).some((block) => block.type === "toolCall") ? undefined : "completed";
		default: return undefined;
	}
}

// Only these types are exclusively context. Other hidden deliveries can wake a run.
const PASSIVE_CONTEXT_TYPES = new Set([
	"tips-reminder",
	"mpep-list-compaction-snapshot",
	"mpep-christina-remind",
]);

function isPassiveContext(entry: CustomMessageEntry): boolean {
	if (entry.display !== false) return false;
	if (PASSIVE_CONTEXT_TYPES.has(entry.customType)) return true;

	// Only a tagged v1 forewarning proves passive delivery. Steers and old
	// records remain possible starts, even with identical text and timestamps.
	const details = entry.details;
	return entry.customType === "compact-forewarn-reminder" && !!details && typeof details === "object" &&
		"forewarnVersion" in details && details.forewarnVersion === 1 &&
		"compactionId" in details && (details.compactionId === null || typeof details.compactionId === "string") &&
		"triggerTurn" in details && details.triggerTurn === false;
}

/** Derive rounds from the active branch, without storing another history or duration cache. */
export function collectTurns(entries: readonly SessionEntry[]): CookedTurn[] {
	const turns: CookedTurn[] = [];
	let current: CookedTurn | undefined;
	let pendingCustom: CustomMessageEntry | undefined;
	for (const entry of entries) {
		if (entry.type === "custom_message") {
			if (isPassiveContext(entry)) continue;
			// After a completed reply, hold the next custom message as a possible
			// start until an assistant reply confirms it. Before the initial reply
			// or between tool calls and replies, keep it in the existing round.
			if (!current || (current.assistant && replyOutcome(current.assistant.message))) {
				pendingCustom ??= entry;
			}
			continue;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") {
			pendingCustom = undefined;
			current = { start: entry as UserEntry };
			turns.push(current);
		} else if (entry.message.role === "assistant") {
			if (pendingCustom) {
				current = { start: pendingCustom };
				turns.push(current);
				pendingCustom = undefined;
			}
			if (current) current.assistant = entry as AssistantEntry;
		}
	}
	return turns;
}

export function timingForTurn(turn: CookedTurn | undefined): { outcome: ReplyOutcome; elapsedMs: number } | undefined {
	const assistant = turn?.assistant;
	if (!turn || !assistant) return undefined;
	const outcome = replyOutcome(assistant.message);
	if (!outcome) return undefined;

	// Outer entry timestamps are written at message_end. Inner message timestamps can
	// mark request creation/queueing and would omit generation or include queue wait.
	const elapsedMs = Date.parse(assistant.timestamp) - Date.parse(turn.start.timestamp);
	return Number.isFinite(elapsedMs) && elapsedMs >= 0 ? { outcome, elapsedMs } : undefined;
}

/** Match the text Pi passes to UserMessageComponent, including expanded skill prompts. */
export function userText(message: UserMessage): string {
	const content = message.content ?? [];
	const text = typeof content === "string"
		? content
		: content.filter((block) => block.type === "text").map((block) => block.text).join("");
	const skill = parseSkillBlock(text);
	return skill ? skill.userMessage ?? "" : text;
}

export interface TurnAnchor {
	turn: CookedTurn;
	top: number;
	bottom: number;
}

export function nearestTurn(anchors: readonly TurnAnchor[], center: number): CookedTurn | undefined {
	// Painted message ranges are ordered and disjoint. Only the ranges on
	// either side of the focus row can win; exact ties favor the later one.
	let low = 0;
	let high = anchors.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (anchors[mid]!.bottom < center) low = mid + 1;
		else high = mid;
	}
	const previous = anchors[low - 1];
	const next = anchors[low];
	if (!next) return previous?.turn;
	if (!previous || next.top - center <= center - previous.bottom) return next.turn;
	return previous.turn;
}

/** Seconds carry into minutes, hours and days; keep all lower units visible. */
export function formatElapsed(totalSeconds: number): string {
	const seconds = Math.max(0, Math.floor(totalSeconds));
	const d = Math.floor(seconds / 86400);
	const h = Math.floor((seconds % 86400) / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (d > 0) return `${d}d ${h}h ${m}m ${s}s`;
	if (h > 0) return `${h}h ${m}m ${s}s`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}
