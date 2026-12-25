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

/** The child can open an existing mailbox, never create, truncate or redirect one.
 * Check the descriptor before doing I/O, and both names and handles afterwards. */
export function withReportFile<T>(file: string, pin: string, writable: boolean, use: (fd: number, size: number) => T): T {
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
		check(fs.fstatSync(fd, { bigint: true }));
		check(statReportPath(file));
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
