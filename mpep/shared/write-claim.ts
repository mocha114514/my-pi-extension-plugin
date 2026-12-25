import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// Local filesystem and a single host/PID namespace only. A live, reused or
// inaccessible PID is not evidence of a crash. Never reclaim another name.
function writerIsGone(suffix: string): boolean {
	const match = /^([1-9]\d{0,9})\.[0-9a-f]{32}$/.exec(suffix);
	if (!match) return false;
	const pid = Number(match[1]);
	if (pid === process.pid || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function soleWriter(directory: string, stage: string, own: string): boolean {
	let visible = false;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === own) {
			visible = entry.isFile();
			continue;
		}
		if (entry.name === stage) return false; // A fixed claim carries no PID evidence.
		if (!entry.name.startsWith(`${stage}.`)) continue;
		if (!entry.isFile() || !writerIsGone(entry.name.slice(stage.length + 1))) return false;
	}
	return visible;
}

/**
 * One attempt, with no wait policy. Publish our unique name before scanning:
 * a later contender must see us or read the result of our completed write.
 * Keep the claim through all I/O and release it in finally, even on error.
 */
export function tryWriteClaim(directory: string, stage: string) {
	const name = `${stage}.${process.pid}.${randomUUID().replaceAll("-", "")}`;
	const path = join(directory, name);
	const fd = openSync(path, "wx", 0o600);
	let owned = true;

	// The manager writes directly to this descriptor. Its rename consumes
	// the claim atomically; never unlink the old name after a successful move.
	function finish(target?: string): void {
		if (!owned) return;
		owned = false;
		let published = false;
		try {
			closeSync(fd);
			if (target !== undefined) {
				renameSync(path, target);
				published = true;
			}
		} finally {
			if (!published) unlinkSync(path);
		}
	}

	let granted = false;
	try {
		granted = soleWriter(directory, stage, name);
		if (granted) {
			return {
				fd,
				publish: (target: string) => finish(target),
				release: () => finish(),
			};
		}
	} finally {
		// Withdraw before the caller backs off, including on a failed scan.
		if (!granted) finish();
	}
}
