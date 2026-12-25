// Captures terminal-bound stderr while Pi is rendering the interactive UI.

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { StderrLogBuffer } from "./buffer.ts";
import { isStderrModalActive, showStderrModal } from "./modal.ts";
import { type OverlayOwner, standalone } from "./overlay.ts";
import { dismissStderrToast, showStderrToast } from "./toast.ts";

const patchSlot = Symbol.for("mpep.stderr-guard.interceptor");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

type WriteCallback = (error?: Error | null) => void;

function isTuiRendering(tui: TUI): boolean {
	// Pi 1.11 has no public running-state getter. Its interactive TUI proxy forwards
	// reads to the current renderer, including after a regular/fullscreen switch.
	// ownsTerminal excludes pre-start; stopped flips at the start of stop(), before
	// terminal cleanup can throw and before uncaughtCrash prints to stderr.
	const state = tui as TUI & { readonly ownsTerminal?: boolean; readonly stopped?: boolean };
	return state.ownsTerminal === true && state.stopped === false;
}

export function installStderrInterceptor(
	getTui: () => TUI | undefined,
	stderrBuffer: StderrLogBuffer,
	getTheme: () => Theme,
	stderr = process.stderr,
	owner: OverlayOwner = standalone,
): () => void {
	// Restore the previous guard before capturing the write method to avoid stacking.
	patches[patchSlot]?.();
	if (stderr.isTTY !== true) return () => {};

	return patchWrite(stderr, { getTui, buffer: stderrBuffer, getTheme, owner });
}

interface Capture {
	owner: OverlayOwner;
	getTui: () => TUI | undefined;
	buffer: StderrLogBuffer;
	getTheme: () => Theme;
}

// Keep session references in one releasable binding, even when another wrapper
// retains guardedWrite after uninstall. Never capture the installer's arguments.
function patchWrite(stderr: typeof process.stderr, capture: Capture | undefined): () => void {
	const originalDescriptor = Object.getOwnPropertyDescriptor(stderr, "write");
	const originalWrite = stderr.write;

	const guardedWrite = function (
		this: typeof stderr,
		chunk: string | Uint8Array,
		encodingOrCb?: BufferEncoding | WriteCallback,
		cb?: WriteCallback,
	): boolean {
		const active = capture;
		// Check the runner even for bypass writes (including a standalone BEL).
		if (
			!active || !active.owner.ensureCurrent() || stderr.isTTY !== true ||
			(typeof chunk !== "string" && !(chunk instanceof Uint8Array))
		) {
			return Reflect.apply(originalWrite, this, arguments);
		}

		// Pass standalone bells through without disturbing a partial UTF-8 character.
		// A BEL terminating an open control string belongs to the captured stream.
		const bell = typeof chunk === "string" ? chunk === "\x07" : chunk.length === 1 && chunk[0] === 7;
		if (bell && !active.buffer.expectsBell) return Reflect.apply(originalWrite, this, arguments);
		const tui = active.getTui();
		if (!tui || !isTuiRendering(tui)) return Reflect.apply(originalWrite, this, arguments);

		const addedCount = active.buffer.append(chunk);
		const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		if (typeof callback === "function") process.nextTick(callback, null);

		// append has committed the write. UI failure must never replay it on the
		// original stream or catch an exception from the caller's write callback.
		if (addedCount > 0 && capture === active && !isStderrModalActive(active.owner)) {
			try {
				showStderrToast(tui, () => {
					if (capture === active) showStderrModal(tui, active.buffer, active.getTheme, active.owner);
				}, addedCount, active.owner);
			} catch {
				dismissStderrToast(active.owner);
			}
		}
		return true;
	};

	stderr.write = guardedWrite;

	const dispose = () => {
		if (!capture) return;
		const { owner } = capture;
		capture.buffer.endStream();
		capture = undefined;
		// Do not overwrite a later wrapper. If it retained ours, it now only forwards writes.
		if (stderr.write === guardedWrite) {
			if (originalDescriptor) Object.defineProperty(stderr, "write", originalDescriptor);
			else Reflect.deleteProperty(stderr, "write");
		}
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
		dismissStderrToast(owner);
	};

	patches[patchSlot] = dispose;
	return dispose;
}
