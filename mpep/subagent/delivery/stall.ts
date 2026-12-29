/** One advisory wake per uninterrupted stretch of silence. Progress and
 * external waits also revoke any warning still held by the parent's FIFO.
 * Nothing here probes RPC, sends a prompt or participates in settlement. */
export function watchSilence(
	seconds: number,
	signal: AbortSignal,
	notify: (stillSilent: () => boolean) => void,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let interval = 0;
	let closed = false;

	function pause() {
		interval++;
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	function arm(current: number, remainingMs: number) {
		// Role settings are seconds. A delay above Node's signed timer range
		// would otherwise fire almost immediately instead of waiting longer.
		const delay = Math.min(remainingMs, 2_147_483_647);
		timer = setTimeout(() => {
			if (current !== interval) return;
			timer = undefined;
			if (remainingMs > delay) arm(current, remainingMs - delay);
			else notify(() => current === interval);
		}, delay);
		timer.unref?.();
	}

	function progress() {
		if (closed || seconds <= 0) return;
		pause();
		arm(interval, seconds * 1_000);
	}

	function close() {
		closed = true;
		pause();
		signal.removeEventListener("abort", close);
	}

	// Retirement may revoke the dispatch well before the process actually exits.
	if (signal.aborted) close();
	else signal.addEventListener("abort", close, { once: true });
	return { progress, pause, close };
}
