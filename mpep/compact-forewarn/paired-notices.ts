import {
	buildSessionProjection,
	type ContextEvent,
	type ExtensionContext,
	type ProjectedSessionEntry,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

export const COMPLETION_TYPE = "compact-forewarn-completed";

type Messages = ContextEvent["messages"];
type Message = Messages[number];

function link(message: Message) {
	if (message.role !== "custom" || message.customType !== COMPLETION_TYPE) return;
	const d = message.details;
	if (d && typeof d === "object" && "version" in d && d.version === 1 &&
		"userId" in d && typeof d.userId === "string" && "compactionId" in d && typeof d.compactionId === "string") {
		return { userId: d.userId, compactionId: d.compactionId };
	}
}

interface Pair {
	userId: string;
	user?: { index: number; timestamp: number };
	notice: Message;
	noticeIndex: number;
}

// Keep only the links in the *selected* projection. An omitted user and a
// checkpoint which retained just the notice both leave an inactive link.
function pairsIn(entries: ProjectedSessionEntry[]) {
	const pairs = new Map<string, Pair>();
	let userIndex = -1;
	for (const [index, entry] of entries.entries()) {
		if (entry.sourceEntry.type === "message") userIndex = index;
		if (entry.sourceEntry.type !== "custom_message" || !entry.messages.length) continue;
		const notice = entry.messages[0];
		const details = link(notice);
		if (!details) continue;
		const source = entries[userIndex];
		const user = source?.sourceEntry.id === details.userId && source.messages[0]?.role === "user"
			? { index: userIndex, timestamp: source.messages[0].timestamp } : undefined;
		pairs.set(details.compactionId, { userId: details.userId, user, notice, noticeIndex: index });
	}
	return pairs;
}

type Pairs = ReturnType<typeof pairsIn>;

// The journal ID establishes ownership. Check that the corresponding user
// still exists in this transformed view; never restore its old text or images.
function userPosition(messages: Messages, timestamp: number): number {
	let i = messages.length - 1;
	while (i >= 0 && messages[i].role === "custom") i--;
	return messages[i]?.role === "user" && messages[i].timestamp === timestamp ? i : -1;
}

function reorder(messages: Messages, pairs: Pairs): Messages {
	const out: Messages = [];
	for (const message of messages) {
		const details = link(message);
		const pair = details && pairs.get(details.compactionId);
		if (!pair || pair.userId !== details?.userId) {
			out.push(message);
		} else if (pair.user) {
			const i = userPosition(out, pair.user.timestamp);
			if (i >= 0) out.splice(i, 0, message);
		}
	}
	return out;
}

export class PairedNotices {
	private leaf?: string | null;
	private pairs: Pairs = new Map();

	reset(): void {
		this.leaf = undefined;
		this.pairs.clear();
	}

	project(messages: Messages, ctx: ExtensionContext): Messages {
		if (!messages.some(link)) return messages;
		// Ordinary turns only inspect the new journal suffix. Rebuild on a
		// new pair, branch, compaction or an edit to a linked user.
		const manager = ctx.sessionManager;
		const leaf = manager.getLeafId();
		let id = leaf;
		while (id && id !== this.leaf && this.leaf !== undefined) {
			const entry = manager.getEntry(id);
			if (!entry || entry.type === "compaction" ||
				(entry.type === "custom_message" && entry.customType === COMPLETION_TYPE) ||
				(entry.type === "context_edit" && [...this.pairs.values()].some(p => p.userId === entry.targetId))) break;
			id = entry.parentId;
		}
		if (id !== this.leaf) this.pairs = pairsIn(manager.buildSessionProjection().entries);
		this.leaf = leaf;
		return reorder(messages, this.pairs);
	}
}

/** Summarization bypasses context. Treat the two prepared slices as one
 * conversation, keeping a split user turn together in the prefix summary. */
export function projectSummary({ branchEntries, preparation }: SessionBeforeCompactEvent): void {
	if (!branchEntries.some(e => e.type === "custom_message" && e.customType === COMPLETION_TYPE)) return;
	const { entries } = buildSessionProjection(branchEntries);
	const pairs = pairsIn(entries);
	if (!pairs.size) return;
	const cut = entries.findIndex(e => e.sourceEntry.id === preparation.firstKeptEntryId);
	if (cut < 0) return;
	let history = preparation.messagesToSummarize;
	let prefix = preparation.turnPrefixMessages;

	// Pi treats every custom message as a possible turn start. If the prefix
	// starts between the two entries, bring the user and intervening entries
	// along with it. Only this turn can straddle the two summary slices.
	for (const message of prefix) {
		if (message.role !== "custom") break;
		const details = link(message);
		const pair = details && pairs.get(details.compactionId);
		if (!pair?.user || pair.userId !== details?.userId) continue;
		const i = userPosition(history, pair.user.timestamp);
		if (i >= 0) {
			prefix = [...history.slice(i), ...prefix];
			history = history.slice(0, i);
		}
		break;
	}

	// A cut at the notice itself (or an intervening custom) would keep
	// just the notice. Summarize it once with its user. The next projection
	// suppresses the stranded copy by ID, even after a reload or another cut.
	for (const pair of pairs.values()) {
		if (!pair.user || pair.user.index >= cut || pair.noticeIndex < cut) continue;
		if (prefix.length) prefix = [...prefix, pair.notice];
		else history = [...history, pair.notice];
		break;
	}
	preparation.messagesToSummarize = reorder(history, pairs);
	preparation.turnPrefixMessages = reorder(prefix, pairs);
}
