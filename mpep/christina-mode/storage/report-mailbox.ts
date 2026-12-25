import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { workerOrdinal } from "../paths.ts";
import { sanitizeControlText } from "../worker/types.ts";
import { decodeReport, reportBytes, reportPin, statReportPath, withReportFile } from "./report-files.ts";
import { readReportEntry, type ReportEntry, type ReportReference, type ReportTranscript } from "./report-source.ts";

/** One foreground-issued reportId per logical task, not per provider attempt.
 * A retry or an Ask continuation must keep the original grant. */
export interface ReportIdentity {
	storageKey: string;
	mainSessionId: string;
	workerId: string;
	sessionId: string;
	instanceId: string;
	reportId: string;
}

export interface ReportGrant {
	version: 1;
	identity: ReportIdentity;
	slotPin: string;
	filePin: string;
	transcript?: ReportTranscript;
	/** Private per-task capability. Never include it in a wake, prompt or history. */
	key: string;
}

/** Input is an adjudicated task result, never an arbitrary Pi message. The
 * caller must resolve pending answers, retry and compaction before publication. */
export type TerminalReport = {
	boundary: "settled" | "followUp";
	completedAt: number;
	elapsedSeconds: number;
} & (
	| { kind: "finished" | "length"; text: string }
	| { kind: "failed"; error: string }
	| { kind: "aborted" }
);

type Body = { terminal: TerminalReport; reference?: ReportReference };

export function reportIdentity(value: ReportIdentity): ReportIdentity {
	const { storageKey, mainSessionId, workerId, sessionId, instanceId, reportId } = value;
	if (![storageKey, mainSessionId, workerId, sessionId, instanceId, reportId].every(field =>
		typeof field === "string" && field.length > 0 && field.length <= 512 && !/[\x00-\x1f\x7f]/.test(field)) ||
		!workerOrdinal(workerId) || !/^[a-zA-Z0-9_-]+$/.test(storageKey) ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(reportId)) {
		throw new Error("Invalid report identity.");
	}
	return { storageKey, mainSessionId, workerId, sessionId, instanceId, reportId };
}

export function reportSlotPin(slot: string, identity: ReportIdentity): string {
	const workers = path.dirname(slot);
	const archive = path.dirname(workers);
	if (!path.isAbsolute(slot) || path.basename(slot) !== identity.workerId || path.basename(workers) !== "workers" ||
		path.basename(archive) !== identity.storageKey) throw new Error("Wrong worker report slot.");
	return [archive, workers, slot].map(dir => reportPin(statReportPath(dir), true)).join("/");
}

export function mailboxFile(slot: string, identity: ReportIdentity): string {
	return path.join(slot, `.report-${reportIdentity(identity).reportId}.pending`);
}

function validateGrant(slot: string, grant: ReportGrant): string {
	const identity = reportIdentity(grant.identity);
	if (grant.version !== 1 || typeof grant.key !== "string" || !/^[a-f0-9]{64}$/.test(grant.key) ||
		grant.slotPin !== reportSlotPin(slot, identity)) {
		throw new Error("Unsupported or stale report grant.");
	}
	return mailboxFile(slot, identity);
}

function canonicalTerminal(value: TerminalReport): TerminalReport {
	const { boundary, completedAt, elapsedSeconds, kind } = value;
	// Reject activity snapshots with extra state (e.g. a pending Ask), not
	// just unknown outcomes. A sender must explicitly supply its verdict.
	const field = kind === "failed" ? "error" : kind === "aborted" ? undefined : "text";
	if (Object.keys(value).some(key => key !== field && !["boundary", "completedAt", "elapsedSeconds", "kind"].includes(key))) {
		throw new Error("Unexpected report fields.");
	}
	if ((boundary !== "settled" && boundary !== "followUp") || !Number.isSafeInteger(completedAt) || completedAt < 0 ||
		!Number.isSafeInteger(elapsedSeconds) || elapsedSeconds < 0) throw new Error("Invalid report boundary.");
	const base = { boundary, completedAt, elapsedSeconds };
	if (kind === "aborted") return { ...base, kind };
	if (kind === "failed" && typeof value.error === "string" && value.error.trim()) {
		return { ...base, kind, error: sanitizeControlText(value.error, 240) || "Worker failed." };
	}
	if ((kind === "finished" || kind === "length") && typeof value.text === "string") {
		return { ...base, kind, text: value.text };
	}
	throw new Error("Not a terminal report.");
}

function seal(grant: ReportGrant, payload: string): string {
	return createHmac("sha256", Buffer.from(grant.key, "hex"))
		.update("christina-report-v1\n")
		.update(JSON.stringify(reportIdentity(grant.identity)))
		.update("\n")
		.update(payload)
		.digest("hex");
}

/** The caller supplies its own slot and current binding, not a path in a
 * notification. Only the private file created at registration is writable.
 * A single synchronous producer owns the grant. No writes occur on replay. */
export function publishReport(
	slot: string,
	grant: ReportGrant,
	current: ReportIdentity,
	result: TerminalReport,
	entry?: ReportEntry,
): "inline" | "reference" {
	const file = validateGrant(slot, grant);
	if (JSON.stringify(reportIdentity(current)) !== JSON.stringify(reportIdentity(grant.identity))) {
		throw new Error("Report belongs to another worker instance or task.");
	}
	const terminal = canonicalTerminal(result);
	const body: Body = { terminal };
	if (grant.transcript && entry && "text" in terminal && terminal.text.trim()) {
		try {
			const source = readReportEntry(slot, current.sessionId, grant.transcript, entry, terminal.kind === "length", true);
			if (source.text === terminal.text) {
				body.reference = source.reference;
				terminal.text = "";
			}
		} catch { /* No durable, exact match: publish one self-contained copy instead. */ }
	}
	const payload = JSON.stringify(body);
	const bytes = Buffer.from(`${seal(grant, payload)}\n${payload}`);
	withReportFile(file, grant.filePin, true, (fd, size) => {
		if (!size) fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
		if (fs.fstatSync(fd).size !== bytes.length || !reportBytes(fd, 0, bytes.length).equals(bytes)) {
			throw new Error("Conflicting or incomplete report publication.");
		}
	});
	validateGrant(slot, grant);
	return body.reference ? "reference" : "inline";
}

/** Reading a complete frame can race the producer's fsync. Sync before using
 * it ourselves as well. No prefix or malformed frame is a completion. */
export function collectReport(slot: string, grant: ReportGrant): { terminal: TerminalReport; seal: string } | undefined {
	const file = validateGrant(slot, grant);
	const raw = withReportFile(file, grant.filePin, true, (fd, size) => {
		if (!size) return;
		fs.fsyncSync(fd);
		const bytes = reportBytes(fd, 0, size);
		if (fs.fstatSync(fd).size !== size) throw new Error("Report publication in progress.");
		return decodeReport(bytes);
	});
	if (raw === undefined) return;
	const payload = raw.slice(65);
	const signature = seal(grant, payload);
	if (raw[64] !== "\n" || raw.slice(0, 64) !== signature) throw new Error("Incomplete or invalid report seal.");
	const body = JSON.parse(payload) as Body;
	const terminal = canonicalTerminal(body.terminal);
	if (body.reference !== undefined) {
		if (!grant.transcript || !("text" in terminal) || terminal.text !== "") throw new Error("Invalid report reference.");
		const { text, reference } = readReportEntry(slot, grant.identity.sessionId, grant.transcript, body.reference,
			terminal.kind === "length", false);
		if (!text.trim() || reference.digest !== body.reference.digest) throw new Error("Report source changed.");
		terminal.text = text;
	}
	validateGrant(slot, grant);
	return { terminal, seal: signature };
}
