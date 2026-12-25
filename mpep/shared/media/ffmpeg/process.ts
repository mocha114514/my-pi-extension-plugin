import childProcess from "node:child_process";
import { isLocalExecutable } from "./distribution/runtime.mjs";

const MAX_ACTIVE = 2;
const MAX_WAITING = 32;
const MAX_STATS_BYTES = 2 * 1024 * 1024;
const PROCESS_TIMEOUT_MS = 120_000;

// Limit whole reads, not individual children. A sparse read can retain earlier
// batches while spawning the next one. All readers share the same budget.
let active = 0;
const waiting: Array<() => void> = [];

function abortError(): Error {
	// The caller's reason can itself contain the input path or other private data.
	return Object.assign(new Error("Media read aborted"), { name: "AbortError" });
}

export function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError();
}

function acquire(signal?: AbortSignal): Promise<void> {
	checkAbort(signal);
	if (active < MAX_ACTIVE) {
		active++;
		return Promise.resolve();
	}
	if (waiting.length >= MAX_WAITING) throw new Error("Media reader is busy");

	return new Promise((resolve, reject) => {
		const resume = () => {
			signal?.removeEventListener("abort", cancel);
			resolve();
		};
		const cancel = () => {
			waiting.splice(waiting.indexOf(resume), 1);
			reject(abortError());
		};
		waiting.push(resume);
		signal?.addEventListener("abort", cancel, { once: true });
	});
}

export async function withMediaSlot<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
	await acquire(signal);
	try {
		checkAbort(signal);
		return await read();
	} finally {
		const next = waiting.shift();
		if (next) next();
		else active--;
	}
}

/** Stop waiting for non-abortable filesystem work and never expose the caller's abort reason. */
export function waitForSetup<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return pending;
	return new Promise((resolve, reject) => {
		const cancel = () => reject(abortError());
		signal.addEventListener("abort", cancel, { once: true });
		pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
		if (signal.aborted) cancel();
	});
}

export interface ProcessOutput {
	data: Buffer;
	stats: Buffer;
}

/**
 * Only pipe:1 (payload) and pipe:2 (explicit numeric encoder stats) are used.
 * Never inherit FFREPORT, forward stderr, or include a spawn error in a rejection:
 * each could disclose the input name or the command line. Wait for close even on
 * cancellation so a slot is not recycled while its child or pipes are still live.
 */
export async function runMediaProcess(
	binary: string,
	args: string[],
	maxBytes: number,
	signal?: AbortSignal,
): Promise<ProcessOutput> {
	checkAbort(signal);
	if (!isLocalExecutable(binary)) throw new Error("Invalid local media executable");
	if (maxBytes <= 0) throw new RangeError("Media output limit exceeded");

	return new Promise((resolve, reject) => {
		const failed = new Error("Local media processing failed");
		let child;
		try {
			child = childProcess.spawn(binary, args, {
				shell: false,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
			});
		} catch {
			reject(failed);
			return;
		}

		let failure: Error | undefined;
		const stop = (error: Error) => {
			if (failure) return;
			failure = error;
			// No shell or process tree. Target only this owned, read-only child.
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		};
		const cancel = () => stop(abortError());
		const timer = setTimeout(() => stop(new Error("Media processing timed out")), PROCESS_TIMEOUT_MS);
		const data: Buffer[] = [];
		const stats: Buffer[] = [];
		let bytes = 0;
		let statBytes = 0;

		child.stdout.on("data", (chunk: Buffer) => {
			if (failure) return;
			bytes += chunk.length;
			if (bytes > maxBytes) stop(new RangeError("Media output limit exceeded"));
			else data.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (failure) return;
			statBytes += chunk.length;
			if (statBytes > MAX_STATS_BYTES) stop(new RangeError("Media statistics limit exceeded"));
			else stats.push(chunk);
		});
		child.on("error", () => stop(failed));
		child.stdout.on("error", () => stop(failed));
		child.stderr.on("error", () => stop(failed));
		child.once("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			if (failure || code !== 0) reject(failure ?? failed);
			else resolve({ data: Buffer.concat(data, bytes), stats: Buffer.concat(stats, statBytes) });
		});
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
	});
}
