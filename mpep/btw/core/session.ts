import type { BtwCapture, BtwExchange, BtwRequest, BtwResult, BtwSnapshot, BtwThinking } from "./contracts.ts";

export interface BtwTurn extends BtwExchange {
	readonly outcome: BtwResult["kind"];
}

/** Display data only. Neither the background nor the adapter is part of a view. */
export interface BtwState {
	readonly open: boolean;
	readonly background: "empty" | "loading" | "ready" | "unavailable";
	readonly thinking?: BtwThinking;
	readonly draft: string;
	readonly turns: readonly BtwTurn[];
	readonly generating?: BtwExchange;
}

export type BtwConfirmation = (signal: AbortSignal) => boolean | Promise<boolean>;
export type BtwRefresh = "updated" | "unavailable" | "declined" | "stale";

interface Sampling {
	readonly controller: AbortController;
	/** Owned here only while waiting for consent. */
	candidate?: BtwSnapshot;
}

const empty: BtwState = Object.freeze({
	open: false,
	background: "empty",
	draft: "",
	turns: Object.freeze([]),
});

/** Only completed exchanges are context. Never silently retry a rejected or
 * interrupted question, or pass UI status, partial output or drafts to the adapter. */
function history(turns: readonly BtwTurn[]): readonly BtwExchange[] {
	return Object.freeze(turns
		.filter(turn => turn.outcome === "done")
		.map(({ question, answer }) => Object.freeze({ question, answer })));
}

/** One in-memory conversation per host binding. Ordinary UI rebinding, new
 * main turns and compaction need no calls. The host supplies a fresh capture
 * function on demand; the controller never keeps a live Pi context. */
export class BtwSession {
	#state = empty;
	#snapshot?: BtwSnapshot;
	#sampling?: Sampling;
	#answer?: AbortController;
	#disposed = false;
	#changed?: () => void;

	constructor(changed?: () => void) {
		this.#changed = changed;
	}

	get state(): BtwState { return this.#state; }

	#update(patch: Partial<BtwState>, source: "change" | "delta" = "change"): void {
		this.#state = Object.freeze({ ...this.#state, ...patch });
		// Only a delta from the same live answer can extend the preview under
		// an existing confirmation. Starting or finishing a turn still revokes it.
		if (source !== "delta" && this.#sampling?.candidate) this.#discardSampling();
		this.#changed?.();
	}

	#discardSampling(next?: Sampling): void {
		const pending = this.#sampling;
		this.#sampling = next;
		pending?.controller.abort();
		pending?.candidate?.release();
	}

	/** Install the next generation before aborting anything: abort listeners
	 * can synchronously deliver a terminal event from the previous one. */
	#replace(snapshot?: BtwSnapshot): void {
		const previous = this.#snapshot;
		const answer = this.#answer;
		this.#answer = undefined;
		this.#snapshot = snapshot;
		this.#state = snapshot ? Object.freeze({
			...empty,
			open: this.#state.open,
			background: "ready",
			thinking: snapshot.thinking,
		}) : empty;
		this.#discardSampling();
		answer?.abort();
		previous?.release();
		this.#changed?.();
	}

	/** Call on a committed tree or session change, not a navigation attempt. */
	reset(): void {
		if (!this.#disposed) this.#replace();
	}

	/** A retired runner (reload or exit) cannot be reopened by an old callback. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#changed = undefined;
		this.#replace();
	}

	/** Reopening retries a missing background, never a pending capture or a question. */
	async toggle(capture: BtwCapture): Promise<void> {
		if (this.#disposed) return;
		if (this.#state.open) return this.collapse();
		if (this.#snapshot || this.#sampling) return this.#update({ open: true });
		await this.#sample(capture);
	}

	collapse(): void {
		if (this.#state.open) this.#update({ open: false });
	}

	refresh(capture: BtwCapture, confirm: BtwConfirmation): Promise<BtwRefresh> {
		if (!this.#state.open) return Promise.resolve("stale");
		return this.#sample(capture, confirm);
	}

	async #sample(capture: BtwCapture, confirm?: BtwConfirmation): Promise<BtwRefresh> {
		const opening = !this.#state.open;
		const pending: Sampling = { controller: new AbortController() };
		this.#discardSampling(pending);
		const { signal } = pending.controller;
		if (opening && !signal.aborted) {
			this.#update({ open: true, background: "loading" });
		}
		// Rendering the initial view may synchronously retire this binding.
		if (signal.aborted) return "stale";

		let candidate: BtwSnapshot | undefined;
		try {
			const lease = await capture(signal);
			// Pin the operations, not an adapter's potentially reusable wrapper.
			if (lease) candidate = Object.freeze({
				thinking: lease.thinking,
				respond: lease.respond.bind(lease),
				release: lease.release.bind(lease),
			});
		} catch {
			// Never forward provider exceptions (which may contain headers or input).
		}
		if (this.#sampling !== pending) {
			candidate?.release();
			return "stale";
		}
		if (!candidate) {
			this.#sampling = undefined;
			if (!this.#snapshot) this.#update({ background: "unavailable" });
			return "unavailable";
		}

		// Capture first, then ask about the current conversation. A failure or
		// refusal must not stop the active answer or replace its pinned model.
		const { draft, turns, generating } = this.#state;
		if (draft || turns.length || generating) {
			pending.candidate = candidate;
			let approved = false;
			try {
				approved = this.#state.open && (await confirm?.(signal)) === true;
			} catch {
				// A dismissed or failed dialog is not consent.
			}
			if (this.#sampling !== pending) return "stale";
			if (!approved) {
				this.#discardSampling();
				return "declined";
			}
		}
		this.#sampling = undefined;
		this.#replace(candidate);
		return "updated";
	}

	/** Replace only the next request's selection, even while a reply is streaming. */
	cycleThinking(): void {
		const { open, thinking } = this.#state;
		if (!open || !thinking || thinking.levels.length < 2) return;
		const { level, levels } = thinking;
		const next = levels[(levels.indexOf(level) + 1) % levels.length];
		this.#update({ thinking: Object.freeze({ level: next, levels }) });
	}

	setDraft(draft: string): void {
		if (this.#state.open && this.#snapshot && draft !== this.#state.draft) this.#update({ draft });
	}

	/** Rewind in place, keeping the pinned background. Match the actual turn,
	 * not its text or a position that another conversation might reuse. */
	rewind(turn: BtwTurn): boolean {
		const { open, draft, turns } = this.#state;
		if (!open || !this.#snapshot || this.#answer || this.#sampling || draft) return false;
		const index = turns.indexOf(turn);
		if (index < 0) return false;

		this.#update({
			turns: Object.freeze(turns.slice(0, index)),
			draft: turn.question,
		});
		return true;
	}

	/** Explicit send only. A second press while busy does not enqueue a turn. */
	send(): boolean {
		const { open, draft, turns, thinking } = this.#state;
		const snapshot = this.#snapshot;
		if (!open || !snapshot || this.#answer || !draft.trim()) return false;

		const answer = new AbortController();
		this.#answer = answer;
		this.#update({ draft: "", generating: Object.freeze({ question: draft, answer: "" }) });
		if (this.#answer !== answer) return false;
		const request: BtwRequest = Object.freeze({
			history: history(turns),
			question: draft,
			...(thinking && { thinkingLevel: thinking.level }),
			signal: answer.signal,
			onDelta: (text: string) => {
				const current = this.#state.generating;
				if (this.#answer !== answer || !current || typeof text !== "string" || !text) return;
				this.#update({ generating: Object.freeze({ question: draft, answer: current.answer + text }) }, "delta");
			},
		});
		const fail = () => this.#finish(answer, { kind: "failed" });
		try {
			void snapshot.respond(request).then(result => this.#finish(answer, result), fail);
		} catch {
			fail();
		}
		return true;
	}

	escape(): void {
		if (!this.#state.open) return;
		if (!this.#answer) return this.collapse();
		const answer = this.#answer;
		this.#finish(answer, { kind: "cancelled" });
		answer.abort();
	}

	#finish(answer: AbortController, result: BtwResult): void {
		const { generating, draft, turns } = this.#state;
		if (this.#answer !== answer || !generating) return;
		this.#answer = undefined;
		// Allow-list the display fields even at an untyped adapter boundary.
		let outcome: BtwTurn["outcome"] = "failed";
		let text = generating.answer;
		if (result?.kind === "done" && typeof result.text === "string") {
			outcome = "done";
			text = result.text;
		} else if (result?.kind === "too-long" || result?.kind === "cancelled") {
			outcome = result.kind;
		}
		const turn = Object.freeze({ question: generating.question, answer: text, outcome });
		// Always keep the full original in the transcript. Restore an oversized
		// question for editing only if that would not erase the next draft.
		this.#update({
			generating: undefined,
			turns: Object.freeze([...turns, turn]),
			draft: turn.outcome === "too-long" && !draft ? turn.question : draft,
		});
	}
}
