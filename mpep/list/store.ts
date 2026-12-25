import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isComplete, parseListState, type ListState } from "./model.ts";

// Keep the session entry tag stable so historical and modern payloads share
// one authoritative stream. ListState.schemaVersion distinguishes their shape.
export const LIST_STATE_ENTRY = "mpep.list.state.v1";
type SessionReader = Pick<ExtensionContext["sessionManager"],
	"getEntries" | "getBranch" | "getSessionId" | "getLeafId" | "getEntry"
>;

// A successful write certifies its ancestors. Ordinary edits only walk the
// intervening transcript; a rewind or sibling branch needs a fresh path check.
function extendsCheckedPath(session: SessionReader, checked: string | undefined): boolean {
	if (!checked) return false;
	let id = session.getLeafId();
	while (id && id !== checked) {
		id = session.getEntry(id)?.parentId ?? null;
	}
	return id === checked;
}

// Replaying a fork uses the same rule as replaying the whole session: the
// first occurrence assigns the number, the last occurrence supplies the state.
function latestRecords(entries: readonly SessionEntry[]): Map<string, unknown> {
	const records = new Map<string, unknown>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== LIST_STATE_ENTRY) continue;
		const data: unknown = entry.data;
		if (
			typeof data !== "object" || data === null ||
			!("id" in data) || typeof data.id !== "string" || data.id.length === 0
		) {
			throw new Error("A saved checklist is missing its identity.");
		}
		records.set(data.id, data);
	}
	return records;
}

/** The session log is authoritative; the UI is only a projection of this state. */
export class ListStore {
	private binding?: { session: SessionReader; id: string; checkedLeaf?: string };
	private lists: ListState[] = [];
	private numbers = new Map<string, number>();
	private problem: Error | undefined;
	private readonly persist: (state: ListState) => void;
	private readonly changed: (state: ListState | undefined) => void;

	constructor(persist: (state: ListState) => void, changed: (state: ListState | undefined) => void) {
		this.persist = persist;
		this.changed = changed;
	}

	/** Numbers are one-based creation positions, including the current list. */
	get count(): number {
		if (this.problem) throw this.problem;
		return this.lists.length;
	}

	restore(session: SessionReader): void {
		this.lists = [];
		this.numbers.clear();
		this.problem = undefined;
		this.binding = undefined;
		try {
			// The whole session owns the lists, not the current /tree branch.
			const records = latestRecords(session.getEntries());
			this.lists = [...records.values()].map(parseListState);
			this.binding = { session, id: session.getSessionId() };
			this.numbers = new Map(this.lists.map((state, index) => [state.id, index + 1]));
		} catch (error) {
			this.problem = new Error(`The saved checklist is invalid: ${error instanceof Error ? error.message : String(error)}`);
		}
		this.changed(this.lists.at(-1));
	}

	read(listNumber?: number): ListState | undefined {
		if (this.problem) throw this.problem;
		if (listNumber === undefined) return this.lists.at(-1);
		if (!Number.isSafeInteger(listNumber) || listNumber < 1) {
			throw new Error("listNumber must be a positive safe integer.");
		}
		const state = this.lists[listNumber - 1];
		if (!state) {
			throw new Error(`Unknown checklist number: ${listNumber}. Use list_history to inspect available numbers.`);
		}
		return state;
	}

	/** Return only archived identities, without copying full goals or tasks. */
	history(): { listNumber: number; title: string }[] {
		if (this.problem) throw this.problem;
		return this.lists.slice(0, -1).map((state, index) => ({
			listNumber: index + 1,
			title: state.title,
		}));
	}

	private persistChange(next: ListState, replacing?: ListState): void {
		const binding = this.binding;
		if (!binding) return this.persist(next);

		const { session, id } = binding;
		const assertBound = () => {
			if (this.binding !== binding || session.getSessionId() !== id) {
				throw new Error("The checklist session changed. Restore it before writing.");
			}
		};
		assertBound();
		if (replacing || (this.lists.length > 1 && !extendsCheckedPath(session, binding.checkedLeaf))) {
			// /fork copies only the live path. Only creation carries a missing
			// predecessor. An edit repairs visible archives, never the current list:
			// the next write already provides its complete new state.
			const path = latestRecords(session.getBranch());
			for (const state of this.lists) {
				if (state.id === next.id) continue;
				if (state !== replacing && !path.has(state.id)) continue;
				if (isDeepStrictEqual(path.get(state.id), state) || !isComplete(state)) continue;

				// Each append is independently replayable. If a later write fails,
				// retrying sees this final state and consumes no extra list number.
				this.persist(state);
				assertBound();
			}
		}

		try {
			this.persist(next);
		} catch (error) {
			// Pi rolls back failed writes, but an entry_appended listener can
			// throw *after* persistence. Never let a retry bypass a durable list.
			assertBound();
			if (isDeepStrictEqual(latestRecords(session.getEntries()).get(next.id), next)) {
				this.restore(session);
			}
			throw error;
		}
		assertBound();
		binding.checkedLeaf = session.getLeafId() ?? undefined;
	}

	commit(next: ListState): void {
		const previous = this.read();
		if (next === previous) return;
		const creating = !previous || next.id !== previous.id;
		if (creating) {
			if (this.numbers.has(next.id)) {
				throw new Error("Historical checklists are read-only and cannot become the current checklist again.");
			}
			if (previous && !isComplete(previous)) {
				throw new Error("Cannot replace the checklist while it still contains unfinished items.");
			}
			// Validate before even the first history append. Legacy snapshots are
			// valid on replay but cannot be used to start a new checklist.
			const initial = parseListState(next);
			if (initial.schemaVersion !== 2 || initial.revision !== 1 || initial.items.some(item => item.done)) {
				throw new Error("A new checklist requires a goal, revision 1 and unfinished items.");
			}
		} else if (next.goal !== previous.goal) {
			throw new Error("The checklist goal is fixed at creation and cannot be changed.");
		}
		// Persist before publishing state or assigning a new number. A failed
		// append must neither replace a list nor leave gaps in the sequence.
		this.persistChange(next, creating ? previous : undefined);
		if (!creating) {
			this.lists[this.lists.length - 1] = next;
		} else {
			this.lists.push(next);
			this.numbers.set(next.id, this.lists.length);
		}
		this.changed(next);
	}
}
