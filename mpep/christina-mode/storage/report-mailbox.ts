import { createHmac, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { workerOrdinal } from "../paths.ts";
import { sanitizeControlText } from "../worker/types.ts";
import { decodeReport, publishedSize, reportBytes, reportPin, statReportPath, withReportFile } from "./report-files.ts";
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

export function reportSlotPin(slot: string, identity: Pick<ReportIdentity, "workerId" | "storageKey">): string {
	const workers = path.dirname(slot);
	const archive = path.dirname(workers);
	if (!path.isAbsolute(slot) || path.basename(slot) !== identity.workerId || path.basename(workers) !== "workers" ||
		path.basename(archive) !== identity.storageKey) throw new Error("Wrong worker report slot.");
	return [archive, workers, slot].map(dir => reportPin(statReportPath(dir), true)).join("/");
}

export function mailboxFile(slot: string, identity: ReportIdentity): string {
	return path.join(slot, `.report-${reportIdentity(identity).reportId}.pending`);
}

function validateGrant(slot: string, grant: ReportGrant, current: ReportIdentity): string {
	const identity = reportIdentity(grant.identity);
	if (grant.version !== 1 || typeof grant.key !== "string" || !/^[a-f0-9]{64}$/.test(grant.key) ||
		grant.slotPin !== reportSlotPin(slot, identity)) {
		throw new Error("Unsupported or stale report grant.");
	}
	if (JSON.stringify(reportIdentity(current)) !== JSON.stringify(identity)) {
		throw new Error("Report belongs to another worker instance or task.");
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

function seal(grant: ReportGrant, payload: string, domain = "christina-report-v1"): string {
	return createHmac("sha256", Buffer.from(grant.key, "hex"))
		.update(domain + "\n")
		.update(JSON.stringify(reportIdentity(grant.identity)))
		.update("\n")
		.update(payload)
		.digest("hex");
}

function exactReference(
	slot: string, grant: ReportGrant, entry: ReportEntry | undefined, text: string, truncated: boolean,
): ReportReference | undefined {
	if (!grant.transcript || !entry || !text.trim()) return;
	try {
		const source = readReportEntry(slot, grant.identity.sessionId, grant.transcript, entry, truncated, true);
		if (source.text === text) return source.reference;
	} catch { /* No durable, exact match: publish one self-contained copy instead. */ }
}

function referenceText(slot: string, grant: ReportGrant, entry: ReportReference, truncated: boolean): string {
	if (!grant.transcript) throw new Error("Invalid report reference.");
	const { text, reference } = readReportEntry(slot, grant.identity.sessionId, grant.transcript, entry, truncated, false);
	if (!text.trim() || reference.digest !== entry.digest) throw new Error("Report source changed.");
	return text;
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
	const file = validateGrant(slot, grant, current);
	const terminal = canonicalTerminal(result);
	const body: Body = { terminal };
	if ("text" in terminal) {
		body.reference = exactReference(slot, grant, entry, terminal.text, terminal.kind === "length");
		if (body.reference) terminal.text = "";
	}
	const json = JSON.stringify(body);
	const stop = terminal.boundary === "settled" && (terminal.kind === "failed" || terminal.kind === "aborted");
	withReportFile(file, grant.filePin, true, (fd, size) => {
		// A retry can end in a tool-only stop. Only a signed retirement is
		// reusable; pad the sealed v1 payload so replay needs no truncation.
		const padding = stop ? Math.max(0, size - 65 - Buffer.byteLength(json)) : 0;
		const payload = json + " ".repeat(padding);
		const bytes = Buffer.from(`${seal(grant, payload)}\n${payload}`);
		if (stop && size && reportBytes(fd, 0, 1).toString() === "C") {
			requireRetired(fd, size, grant);
			return writeAndVerify(fd, 0, bytes, grant.filePin);
		}
		if (!size) fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
		if (!publishedSize(fd, bytes.length, grant.filePin) || !reportBytes(fd, 0, bytes.length).equals(bytes)) {
			throw new Error("Conflicting or incomplete report publication.");
		}
	}, true);
	validateGrant(slot, grant, current);
	return body.reference ? "reference" : "inline";
}

/** Reading a complete frame can race the producer's fsync. Sync before using
 * it ourselves as well. No prefix or malformed frame is a completion. */
function readMailbox(slot: string, grant: ReportGrant): string | undefined {
	const file = validateGrant(slot, grant, grant.identity);
	const raw = withReportFile(file, grant.filePin, true, (fd, size) => {
		if (!size) return;
		fs.fsyncSync(fd);
		const bytes = reportBytes(fd, 0, size);
		if (fs.fstatSync(fd).size !== size) throw new Error("Report publication in progress.");
		return decodeReport(bytes);
	});
	validateGrant(slot, grant, grant.identity);
	return raw;
}

export function collectReport(slot: string, grant: ReportGrant): { terminal: TerminalReport; seal: string } | undefined {
	const raw = readMailbox(slot, grant);
	if (raw === undefined) return;
	if (raw.startsWith("C")) {
		const frame = candidateFrame(grant, raw);
		if (!frame.confirmation) return;
		return readConfirmation(slot, grant, frame);
	}
	const payload = raw.slice(65);
	const signature = seal(grant, payload);
	if (raw[64] !== "\n" || raw.slice(0, 64) !== signature) throw new Error("Incomplete or invalid report seal.");
	const body = JSON.parse(payload) as Body;
	const terminal = canonicalTerminal(body.terminal);
	if (body.reference !== undefined) {
		if (!("text" in terminal) || terminal.text !== "") throw new Error("Invalid report reference.");
		terminal.text = referenceText(slot, grant, body.reference, terminal.kind === "length");
	}
	validateGrant(slot, grant, grant.identity);
	return { terminal, seal: signature };
}

/** Evidence of one complete assistant response, NOT a task outcome. In
 * particular a provider error can be retried and a length stop can continue.
 * There is no output ID, notice, boundary or timing verdict in this shape. */
export interface ReportCandidate {
	stopReason: "stop" | "length" | "error" | "aborted";
	text: string;
	errorMessage?: string;
}

// A steer during an accepted compaction can leave a complete response in
// the slot. Its later, independent preflight failure is not a provider error.
// Keep this discriminator in the signed decision, never in the public result.
export const COMPACTION_STOP_ERROR = "Requested compaction did not resume the task.";
export type ReportConfirmation = Pick<TerminalReport, "boundary" | "completedAt" | "elapsedSeconds"> & {
	kind: TerminalReport["kind"] | "compaction_failed";
};

/** Only the live producer gets this attempt-specific handle. Reopening the
 * inbox returns evidence, never a way to certify it or resume execution. */
export interface CandidateHandle {
	readonly storage: "inline" | "reference";
	retire(current: ReportIdentity): void;
	confirm(current: ReportIdentity, decision: ReportConfirmation): void;
}

type CandidateBody = { attempt: string; response: ReportCandidate; reference?: ReportReference };
type CandidateFrame = { signature: string; body: CandidateBody | null; confirmation: string };

function responseEvidence(value: ReportCandidate): ReportCandidate {
	const { stopReason, text, errorMessage } = value;
	if ((stopReason !== "stop" && stopReason !== "length" && stopReason !== "error" && stopReason !== "aborted") ||
		typeof text !== "string" || (errorMessage !== undefined && typeof errorMessage !== "string") ||
		Object.keys(value).some(key => key !== "stopReason" && key !== "text" && key !== "errorMessage")) {
		throw new Error("Invalid report candidate.");
	}
	return { stopReason, text, ...(errorMessage !== undefined ? { errorMessage } : {}) };
}

// Same pre-created inode as v1, distinct framing and seal domains:
//   C<seal> LF <one JSON value, padded to the old byte size> LF [<seal> LF <decision>]
// A signed null is a retired attempt. Erase the old text without granting
// truncate, rename or create rights. Never accumulate a log of earlier turns.
const CANDIDATE_DOMAIN = "christina-candidate-v1";
const CONFIRM_DOMAIN = "christina-confirm-v1";

function candidateFrame(grant: ReportGrant, raw: string): CandidateFrame {
	const end = raw.indexOf("\n", 66);
	if (raw[0] !== "C" || raw[65] !== "\n" || end < 0) throw new Error("Incomplete or conflicting candidate.");
	const payload = raw.slice(66, end);
	const signature = seal(grant, payload, CANDIDATE_DOMAIN);
	if (raw.slice(1, 65) !== signature) throw new Error("Invalid candidate seal.");
	const body = JSON.parse(payload) as CandidateBody | null;
	return { signature, body, confirmation: raw.slice(end + 1) };
}

function requireRetired(fd: number, size: number, grant: ReportGrant): void {
	const prior = candidateFrame(grant, decodeReport(reportBytes(fd, 0, size)));
	if (prior.body !== null || prior.confirmation) throw new Error("Report mailbox already occupied.");
}

function materialize(slot: string, grant: ReportGrant, body: CandidateBody): ReportCandidate {
	const response = responseEvidence(body.response);
	if (body.reference) {
		if (response.text !== "" || (response.stopReason !== "stop" && response.stopReason !== "length")) {
			throw new Error("Invalid candidate reference.");
		}
		response.text = referenceText(slot, grant, body.reference, response.stopReason === "length");
	}
	return response;
}

function adjudicate(response: ReportCandidate, decision: ReportConfirmation): TerminalReport {
	const { kind } = decision;
	// An abort or a failed reservation has independent evidence. Neither
	// may supply replacement text or pass off waiting text as a result.
	if (Object.keys(decision).some(key => !["kind", "boundary", "completedAt", "elapsedSeconds"].includes(key))) {
		throw new Error("Unexpected report confirmation fields.");
	}
	if (kind === "aborted") return canonicalTerminal({ ...decision, kind });
	if (kind === "compaction_failed" && decision.boundary === "settled" &&
		(response.stopReason === "stop" || response.stopReason === "length")) {
		return canonicalTerminal({ ...decision, kind: "failed", error: COMPACTION_STOP_ERROR });
	}
	if (kind === "failed" && response.stopReason === "error") {
		const error = response.errorMessage?.trim() || "provider error (no errorMessage reported)";
		return canonicalTerminal({ ...decision, kind, error });
	}
	if ((kind === "finished" && response.stopReason === "stop") || (kind === "length" && response.stopReason === "length")) {
		return canonicalTerminal({ ...decision, kind, text: response.text });
	}
	throw new Error("Confirmation does not match the report candidate.");
}

function confirmationSeal(grant: ReportGrant, signature: string, payload: string): string {
	return seal(grant, signature + "\n" + payload, CONFIRM_DOMAIN);
}

function readConfirmation(slot: string, grant: ReportGrant, frame: CandidateFrame) {
	const { body, signature, confirmation } = frame;
	const payload = confirmation.slice(65);
	const tag = confirmationSeal(grant, signature, payload);
	if (!body || confirmation[64] !== "\n" || confirmation.slice(0, 64) !== tag) {
		throw new Error("Incomplete or invalid candidate confirmation.");
	}
	const terminal = adjudicate(materialize(slot, grant, body), JSON.parse(payload));
	validateGrant(slot, grant, grant.identity);
	return { terminal, seal: tag };
}

/** Live Ask scheduling only. A recoverable candidate can have a torn decision;
 * here we need the exact signed inline attempt with NO decision bytes at all. */
export function parkedAskSeal(slot: string, grant: ReportGrant): string | undefined {
	const file = validateGrant(slot, grant, grant.identity);
	return withReportFile(file, grant.filePin, false, (fd, size) => {
		if (!size) return;
		const raw = decodeReport(reportBytes(fd, 0, size));
		if (!raw.startsWith("C") || fs.fstatSync(fd).size !== size) return;
		const { body, signature, confirmation } = candidateFrame(grant, raw);
		if (!body || confirmation || body.reference !== undefined || typeof body.attempt !== "string" || !body.attempt) return;
		if (responseEvidence(body.response).stopReason === "stop") return signature;
	});
}

/** Even a torn confirmation cannot destroy the independently sealed response.
 * This reader supplies evidence only. collectReport verifies the entire suffix
 * before it can authorize any foreground side effect. */
export function inspectReportCandidate(slot: string, grant: ReportGrant): ReportCandidate | undefined {
	const raw = readMailbox(slot, grant);
	if (!raw?.startsWith("C")) return;
	const { body, signature, confirmation } = candidateFrame(grant, raw);
	if (!body) return;
	if (confirmation[64] === "\n" && confirmation.slice(0, 64) === confirmationSeal(grant, signature, confirmation.slice(65))) return;
	const response = materialize(slot, grant, body);
	validateGrant(slot, grant, grant.identity);
	return response;
}

function writeAndVerify(fd: number, offset: number, bytes: Buffer, terminalPin?: string): void {
	for (let written = 0; written < bytes.length;) {
		const n = fs.writeSync(fd, bytes, written, bytes.length - written, offset + written);
		if (!n) throw new Error("Incomplete candidate write.");
		written += n;
	}
	fs.fsyncSync(fd);
	if (!publishedSize(fd, offset + bytes.length, terminalPin) || !reportBytes(fd, offset, bytes.length).equals(bytes)) {
		throw new Error("Conflicting or incomplete candidate write.");
	}
}

function writeCandidate(fd: number, size: number, grant: ReportGrant, body: CandidateBody | null): string {
	const json = JSON.stringify(body);
	const padding = Math.max(0, size - 67 - Buffer.byteLength(json));
	const payload = json + " ".repeat(padding);
	const signature = seal(grant, payload, CANDIDATE_DOMAIN);
	writeAndVerify(fd, 0, Buffer.from("C" + signature + "\n" + payload + "\n"));
	return signature;
}

/** Retain only a seal, not a second long-lived copy of the assistant text.
 * Check the exact signed attempt, even after a same-text retry in this task. */
function candidateHandle(slot: string, grant: ReportGrant, signature: string, storage: CandidateHandle["storage"]): CandidateHandle {
	function change(current: ReportIdentity, action: "retire" | ReportConfirmation) {
		const file = validateGrant(slot, grant, current);
		withReportFile(file, grant.filePin, true, (fd, size) => {
			const frame = candidateFrame(grant, decodeReport(reportBytes(fd, 0, size)));
			if (!frame.body || frame.signature !== signature) throw new Error("Stale report candidate.");
			if (action === "retire") {
				if (frame.confirmation) throw new Error("Cannot retire a confirmed or torn report.");
				writeCandidate(fd, size, grant, null);
				return;
			}
			// Revalidate the source before publishing. Append only the small
			// decision, never rewrite the evidence during this crash window.
			adjudicate(materialize(slot, grant, frame.body), action);
			const { kind, boundary, completedAt, elapsedSeconds } = action;
			const payload = JSON.stringify({ kind, boundary, completedAt, elapsedSeconds });
			const suffix = confirmationSeal(grant, signature, payload) + "\n" + payload;
			if (frame.confirmation) {
				if (frame.confirmation !== suffix) throw new Error("Conflicting report confirmation.");
				fs.fsyncSync(fd);
				return;
			}
			writeAndVerify(fd, size, Buffer.from(suffix), grant.filePin);
		}, action !== "retire");
		validateGrant(slot, grant, current);
	}
	return {
		storage,
		retire: current => change(current, "retire"),
		confirm(current, decision) {
			if (!decision || typeof decision !== "object") throw new Error("Missing report confirmation.");
			change(current, decision);
		},
	};
}

/** Called once per complete response, never for partials or tool narration.
 * There is a single producer per grant. Advancing to a new attempt requires
 * explicitly retiring its predecessor with the previous live handle. */
export function stageReportCandidate(
	slot: string, grant: ReportGrant, current: ReportIdentity, value: ReportCandidate, entry?: ReportEntry,
): CandidateHandle {
	const file = validateGrant(slot, grant, current);
	const response = responseEvidence(value);
	const reference = response.stopReason === "stop" || response.stopReason === "length"
		? exactReference(slot, grant, entry, response.text, response.stopReason === "length") : undefined;
	if (reference) response.text = "";
	const signature = withReportFile(file, grant.filePin, true, (fd, size) => {
		if (size) requireRetired(fd, size, grant);
		return writeCandidate(fd, size, grant, { attempt: randomUUID(), response, reference });
	});
	validateGrant(slot, grant, current);
	return candidateHandle(slot, grant, signature, reference ? "reference" : "inline");
}
