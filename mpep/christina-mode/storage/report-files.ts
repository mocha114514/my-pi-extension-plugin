import * as fs from "node:fs";
import * as path from "node:path";
import { fsyncDirectoryBestEffort } from "./fs.ts";

export const statReportPath = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

/** Unlike mtime and size, this pin survives ordinary appends and a cold reopen. */
export function reportPin(info: fs.BigIntStats | undefined, directory = false): string {
	if (!info?.ino || !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n)) {
		throw new Error("Missing or unsafe report storage.");
	}
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export function syncReportDirectory(dir: string): void {
	if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync report directory.");
}

/** A consumer may acknowledge while the publisher still has an open
 * descriptor. Mark just this pinned inode after the durable ACK and before
 * unlink. A missing path, short write or foreign trailer is never a receipt. */
function releaseMarker(pin: string): Buffer {
	return Buffer.from("\0released:" + pin);
}

export function markReportReleased(fd: number, size: number, pin: string): void {
	const marker = releaseMarker(pin);
	if (size >= marker.length && reportBytes(fd, size - marker.length, marker.length).equals(marker)) return;
	if (fs.writeSync(fd, marker, 0, marker.length, size) !== marker.length) throw new Error("Incomplete report release.");
}

export function publishedSize(fd: number, length: number, pin?: string): boolean {
	const size = fs.fstatSync(fd).size;
	if (size === length) return true;
	if (!pin) return false;
	const marker = releaseMarker(pin);
	return size === length + marker.length && reportBytes(fd, length, marker.length).equals(marker);
}

/** The child can open an existing mailbox, never create, truncate or redirect one.
 * Check the descriptor before doing I/O, and both names and handles afterwards. */
export function withReportFile<T>(
	file: string,
	pin: string,
	writable: boolean,
	use: (fd: number, size: number) => T,
	terminalPublication = false,
): T {
	const check = (info: fs.BigIntStats | undefined) => {
		if (reportPin(info) !== pin) throw new Error("Report file identity changed.");
	};
	check(statReportPath(file));
	const flags = (writable ? fs.constants.O_RDWR : fs.constants.O_RDONLY) | (fs.constants.O_NOFOLLOW ?? 0);
	const fd = fs.openSync(file, flags);
	try {
		const info = fs.fstatSync(fd, { bigint: true });
		check(info);
		const result = use(fd, Number(info.size));
		try {
			check(fs.fstatSync(fd, { bigint: true }));
			check(statReportPath(file));
		} catch (error) {
			// Only after sync and exact read-back of a terminal publication.
			// A rename, replacement or ordinary unlink still fails closed.
			if (!terminalPublication || statReportPath(file)) throw error;
			const marker = releaseMarker(pin);
			const final = fs.fstatSync(fd, { bigint: true });
			const offset = Number(final.size) - marker.length;
			if (final.nlink > 1n || final.dev !== info.dev || final.ino !== info.ino || offset < 0 ||
				!reportBytes(fd, offset, marker.length).equals(marker)) throw error;
		}
		return result;
	} finally {
		fs.closeSync(fd);
	}
}

export function reportBytes(fd: number, offset: number, length: number): Buffer {
	const bytes = Buffer.allocUnsafe(length);
	for (let position = 0; position < length;) {
		const read = fs.readSync(fd, bytes, position, length - position, offset + position);
		if (!read) throw new Error("Incomplete report record.");
		position += read;
	}
	return bytes;
}

export function decodeReport(bytes: Buffer): string {
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** Only the exclusive roster owner uses this operation. The fixed private stage
 * belongs to this report alone. A crash before the rename leaves no public body;
 * a retry can discard the stage, never a previously committed destination. */
export function commitReportFile(file: string, content: string, verify: () => void, replacePin?: string): void {
	const stage = `${file}.part`;
	verify();
	const left = statReportPath(stage);
	if (left) {
		reportPin(left);
		fs.unlinkSync(stage);
	}
	const fd = fs.openSync(stage, "wx", 0o600);
	let pin: string;
	try {
		pin = reportPin(fs.fstatSync(fd, { bigint: true }));
		fs.writeFileSync(fd, content, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	verify();
	const prior = statReportPath(file);
	if ((prior ? reportPin(prior) : undefined) !== replacePin || reportPin(statReportPath(stage)) !== pin) {
		throw new Error("Report publication changed.");
	}
	fs.renameSync(stage, file);
	syncReportDirectory(path.dirname(file));
	verify();
	if (reportPin(statReportPath(file)) !== pin) throw new Error("Report publication was replaced.");
}
