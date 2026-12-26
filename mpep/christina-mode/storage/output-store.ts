import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { workerOrdinal } from "../paths.ts";
import { fsyncDirectoryBestEffort, linkPrivateArchive, sameFsIdentity } from "./fs.ts";
import { commitReportFile, syncReportDirectory } from "./report-files.ts";

export interface WorkerCompletionOutput {
	text: string;
	sessionId?: string;
	completedAt: number;
	modelTruncated?: true;
}

export interface WorkerOutput extends WorkerCompletionOutput {
	outputId: string;
}

export interface WorkerOutputSummary {
	outputId: string;
	completedAt: number;
	modelTruncated?: true;
	totalLength: number;
}

type OutputHeader = WorkerOutputSummary & { sessionId?: string };

const OUTPUT_DIR = "outputs";
const MAX_HEADER_BYTES = 4_096;
const OUTPUT_ID = /^[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const stat = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

function checkedDir(dir: string): fs.BigIntStats | undefined {
	const info = stat(dir);
	if (info && !info.isDirectory()) throw new Error("Invalid christina output directory.");
	return info;
}

function validateCompletion(value: WorkerCompletionOutput): void {
	if (typeof value?.text !== "string" || !value.text.trim() ||
		!Number.isSafeInteger(value.completedAt) || value.completedAt < 0 ||
		(value.modelTruncated !== undefined && value.modelTruncated !== true) ||
		(value.sessionId !== undefined && (typeof value.sessionId !== "string" || !value.sessionId || value.sessionId.length > 512))) {
		throw new Error("Invalid christina worker completion output.");
	}
}

/** One write per completed task, in the roster slot that reset already clears. */
export class ChristinaOutputStore {
	private readonly archiveDirectory: string;

	constructor(archiveDirectory: string) {
		this.archiveDirectory = archiveDirectory;
	}

	private open(workerId: string, create = false) {
		if (workerOrdinal(workerId) === undefined) throw new Error("Invalid christina worker ID.");
		const workers = path.join(this.archiveDirectory, "workers");
		const slot = path.join(workers, workerId);
		const dir = path.join(slot, OUTPUT_DIR);
		const parents = [this.archiveDirectory, workers, slot].map(file => [file, checkedDir(file)] as const);
		if (parents.some(([, info]) => !info)) {
			if (create) throw new Error("Cannot save output without an existing christina worker slot.");
			return;
		}
		const checkParents = () => {
			for (const [file, info] of parents) {
				if (!sameFsIdentity(info!, checkedDir(file))) throw new Error("Christina worker slot changed during output access.");
			}
		};
		let info = checkedDir(dir);
		if (!info && create) {
			checkParents();
			fs.mkdirSync(dir, { mode: 0o700 });
			if (!fsyncDirectoryBestEffort(slot)) throw new Error("Could not sync the christina worker slot.");
			info = checkedDir(dir);
		}
		if (!info) return;
		const verify = () => {
			checkParents();
			if (!sameFsIdentity(info, checkedDir(dir))) throw new Error("Christina output directory changed during access.");
		};
		verify();
		return { dir, verify };
	}

	private latestId(dir: string): string | undefined {
		let latest: string | undefined;
		for (const name of fs.readdirSync(dir)) {
			const id = name.slice(0, -6);
			if (name.endsWith(".jsonl") && OUTPUT_ID.test(id) && (latest === undefined || id > latest)) latest = id;
		}
		return latest;
	}

	private readHeader(fd: number, outputId: string): { header: OutputHeader; bodyStart: number } {
		const bytes = Buffer.allocUnsafe(MAX_HEADER_BYTES);
		const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
		const newline = bytes.subarray(0, read).indexOf(0x0a);
		if (newline < 0) throw new Error("Invalid christina output header.");
		const header = JSON.parse(bytes.toString("utf8", 0, newline)) as OutputHeader;
		if (header?.outputId !== outputId || !Number.isSafeInteger(header.completedAt) || header.completedAt < 0 ||
			!Number.isSafeInteger(header.totalLength) || header.totalLength < 1 ||
			(header.modelTruncated !== undefined && header.modelTruncated !== true) ||
			(header.sessionId !== undefined && (typeof header.sessionId !== "string" || !header.sessionId || header.sessionId.length > 512))) {
			throw new Error("Invalid christina output header.");
		}
		return { header, bodyStart: newline + 1 };
	}

	private nextId(dir: string | undefined, suffix?: string, reservedThrough = 0n): string {
		const latest = dir && this.latestId(dir);
		// This order survives reopen, ties in completedAt, and system clock changes.
		const published = latest ? BigInt(`0x${latest.slice(0, 16)}`) : 0n;
		const sequence = (reservedThrough > published ? reservedThrough : published) + 1n;
		const outputId = `${sequence.toString(16).padStart(16, "0")}-${suffix ?? randomUUID()}`;
		if (!OUTPUT_ID.test(outputId)) throw new Error("Christina output sequence exhausted.");
		return outputId;
	}

	/** Reserve display order in the existing ticket, without creating a
	 * directory or publishing an output for an unconfirmed task. */
	planReport(workerId: string, reportId: string, reservedThrough = 0n): string {
		const archive = this.open(workerId);
		const id = this.nextId(archive?.dir, reportId, reservedThrough);
		archive?.verify();
		return id;
	}

	persist(workerId: string, completion: WorkerCompletionOutput, reservedThrough = 0n): WorkerOutputSummary {
		return this.save(workerId, completion, undefined, reservedThrough);
	}

	persistReport(workerId: string, completion: WorkerCompletionOutput, outputId: string, assertOwner: () => void): WorkerOutputSummary {
		if (!OUTPUT_ID.test(outputId)) throw new Error("Invalid reserved report ID.");
		assertOwner();
		return this.save(workerId, completion, { outputId, assertOwner });
	}

	private save(
		workerId: string,
		completion: WorkerCompletionOutput,
		reservation?: { outputId: string; assertOwner(): void },
		reservedThrough = 0n,
	): WorkerOutputSummary {
		validateCompletion(completion);
		const archive = this.open(workerId, true);
		if (!archive) throw new Error("Could not open christina output storage.");
		const { dir, verify } = archive;
		const outputId = reservation?.outputId ?? this.nextId(dir, undefined, reservedThrough);
		const { text, completedAt, sessionId, modelTruncated } = completion;
		const summary: WorkerOutputSummary = {
			outputId, completedAt, totalLength: text.length,
			...(modelTruncated ? { modelTruncated } : {}),
		};
		const header = JSON.stringify({ ...summary, sessionId });
		if (Buffer.byteLength(header) >= MAX_HEADER_BYTES) throw new Error("Christina output header is too large.");
		const file = path.join(dir, `${outputId}.jsonl`);
		verify();
		// Publish the small metadata header and exact text together. Summary reads
		// only the header and does not parse or allocate the full report body.
		const content = `${header}\n${JSON.stringify(text)}`;
		if (reservation) {
			const check = () => {
				reservation.assertOwner();
				verify();
			};
			check();
			const existing = this.read(archive, outputId, "output", fd => fs.readFileSync(fd));
			if (existing === undefined) commitReportFile(file, content, check);
			else {
				if (!existing.equals(Buffer.from(content))) throw new Error("Conflicting reserved report output.");
				syncReportDirectory(dir);
				check();
			}
			return summary;
		}
		const rollback = linkPrivateArchive(file, content, ".output-");
		try {
			verify();
			const written = stat(file);
			if (!written?.isFile() || written.nlink !== 1n || !fsyncDirectoryBestEffort(dir)) {
				throw new Error("Could not confirm durability of the christina worker output.");
			}
		} catch (error) {
			// The helper removes only the path still proven to be our publication.
			rollback();
			throw error;
		}
		return summary;
	}

	private read<T>(
		archive: { dir: string; verify(): void },
		outputId: string,
		purpose: "output" | "summary",
		load: (fd: number, size: bigint) => T,
	): T | undefined {
		const file = path.join(archive.dir, `${outputId}.jsonl`);
		const before = stat(file);
		if (!before) return undefined;
		const matches = (info: fs.BigIntStats | undefined) => info?.isFile() && info.nlink === 1n &&
			sameFsIdentity(before, info) && info.size === before.size && info.mtimeNs === before.mtimeNs;
		if (!matches(before)) throw new Error("Invalid christina output file.");
		let fd: number;
		try {
			fd = fs.openSync(file, "r");
		} catch (error) {
			// Only the optional summary hint may be omitted. A failed open
			// must still leave the exact same private file and slot in place.
			if (purpose !== "summary" || !matches(stat(file))) throw error;
			archive.verify();
			return;
		}
		let output: T | undefined;
		try {
			if (!matches(fs.fstatSync(fd, { bigint: true }))) throw new Error("Christina output file changed before reading.");
			try {
				output = load(fd, before.size);
			} catch (error) {
				// Do not return early: even a broken header needs the post-read
				// descriptor, path and archive checks. Exact reads stay strict.
				if (purpose !== "summary") throw error;
			}
			if (!matches(fs.fstatSync(fd, { bigint: true })) || !matches(stat(file))) {
				throw new Error("Christina output file changed while reading.");
			}
		} finally {
			fs.closeSync(fd);
		}
		archive.verify();
		return output;
	}

	getOutput(workerId: string, outputId: string): WorkerOutput | undefined {
		if (!OUTPUT_ID.test(outputId)) return undefined;
		const archive = this.open(workerId);
		return archive && this.read(archive, outputId, "output", fd => {
			const { header: { completedAt, sessionId, totalLength, modelTruncated }, bodyStart } = this.readHeader(fd, outputId);
			const raw = fs.readFileSync(fd, "utf8");
			// The header's measured byte boundary need not equal its UTF-16 length.
			if (Buffer.byteLength(raw.slice(0, raw.indexOf("\n") + 1)) !== bodyStart) throw new Error("Invalid christina output record.");
			const text = JSON.parse(raw.slice(raw.indexOf("\n") + 1)) as unknown;
			if (typeof text !== "string" || text.length !== totalLength) throw new Error("Christina output body does not match its header.");
			return {
				outputId, completedAt, text,
				...(sessionId !== undefined ? { sessionId } : {}),
				...(modelTruncated ? { modelTruncated } : {}),
			};
		});
	}

	getLatestOutput(workerId: string): WorkerOutputSummary | undefined {
		const archive = this.open(workerId);
		if (!archive) return;
		const id = this.latestId(archive.dir);
		return id === undefined ? undefined : this.read(archive, id, "summary", (fd, size) => {
			const { header, bodyStart } = this.readHeader(fd, id);
			const { outputId, completedAt, totalLength, modelTruncated } = header;
			// A JSON string needs two quotes and at least one byte per UTF-16
			// unit. Reject definite truncation without loading a report body.
			if (size < BigInt(bodyStart + 2) + BigInt(totalLength)) return;
			return { outputId, completedAt, totalLength, ...(modelTruncated ? { modelTruncated } : {}) };
		});
	}
}
