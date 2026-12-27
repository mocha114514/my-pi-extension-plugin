import type { TestContext } from "node:test";
import type { getSharedLifecycle } from "../../../mpep/christina-mode/foreground/lifecycle.ts";

type Lifecycle = Pick<ReturnType<typeof getSharedLifecycle>, "fleet" | "retiring" | "retiringFleets" | "retiringForegrounds">;
export type WaitForRetirement = (stopped: Promise<unknown>) => Promise<void>;

// Capture real timers before the scenarios mock Date and setTimeout. Idle RPC
// pipes are unreferenced, so the finite deadline itself keeps the test alive.
const schedule = setTimeout;
const cancel = clearTimeout;

export async function runForegroundFixture(
	t: Pick<TestContext, "signal" | "diagnostic">,
	deadline: number,
	body: (waitForRetirement: WaitForRetirement) => Promise<void>,
	cleanup: {
		shutdown(): Promise<Lifecycle>;
		restore(): void;
		remove(): void;
	},
): Promise<void> {
	// Leave the runner time to report the original exception, not just its own timeout.
	let cutoff = deadline - 500;
	const limit = Promise.withResolvers<never>();
	let phase = "test body";
	let expired: Error | undefined;
	const expire = () => {
		const reason = t.signal.aborted ? "cancelled" : "timed out";
		expired = new Error(`Foreground fixture ${reason} during ${phase}; exit unconfirmed, directory retained.`);
		limit.reject(expired);
	};
	let timer = schedule(expire, Math.max(1, cutoff - performance.now()));
	t.signal.addEventListener("abort", expire, { once: true });
	const waitForRetirement: WaitForRetirement = async stopped => {
		phase = "fleet retirement";
		await Promise.race([stopped, limit.promise]);
		phase = "test body";
	};

	const errors: unknown[] = [];
	let released = false;
	try {
		t.signal.throwIfAborted();
		if (performance.now() >= cutoff) throw new Error("Foreground fixture setup exhausted the test budget.");
		try {
			await Promise.race([body(waitForRetirement), limit.promise]);
		} catch (error) {
			if (expired) throw error;
			errors.push(error);
			// A failed launch may never supply drain evidence. Bound that wait
			// without giving a failing test a fresh overall budget.
			if (cutoff - performance.now() > 10_000) {
				cancel(timer);
				cutoff = performance.now() + 10_000;
				timer = schedule(expire, 10_000);
			}
		}

		// A race does not cancel its loser. Never tear down a running body or
		// let a late shutdown/retirement continuation remove its directory.
		if (expired) throw expired;
		phase = "session shutdown";
		const shared = await Promise.race([cleanup.shutdown(), limit.promise]);
		await waitForRetirement(Promise.all(shared.retiringFleets.values()));
		if (expired || performance.now() >= cutoff || shared.fleet || shared.retiring.size ||
			shared.retiringFleets.size || shared.retiringForegrounds.size) {
			throw new Error("Foreground cleanup not confirmed; directory retained.");
		}
		released = true;
	} catch (error) {
		errors.push(error);
	} finally {
		cancel(timer);
		t.signal.removeEventListener("abort", expire);
		try {
			cleanup.restore();
			if (released) cleanup.remove();
		} catch (error) {
			errors.push(error);
		}
	}
	for (const error of errors.slice(1)) t.diagnostic(`Additional foreground cleanup failure: ${String(error)}`);
	if (errors.length) throw errors[0];
}
