import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { ReportGrant, ReportIdentity } from "../../storage/report-mailbox.ts";

// Only v2 proves worker-side adjudication and binds an answer to its card.
// This is a transport version, independent of the on-disk grant and mailbox.
// Opt in only on a newly managed child. This marker conveys no authority.
export const REPORT_ENV = "MPEP_CHRISTINA_REPORT_V2";
export const REPORT_PROBE = "mpepReportV2";
export const REPORT_NOTICE = "mpep:christina-report:v2:";
export const REPORT_PROMPT = REPORT_NOTICE + "prompt";
// Advertise only inside the authenticated v2 hello and its ready proof.
export const REPORT_ORIGIN = "subagent-origin-v1";
export const REPORT_HANDOFF = "subagent-handoff-v1";
export const HANDOFF_NOTICE = "handoff:";
export const HANDOFF_COMMAND = REPORT_NOTICE + "handoff";
export const REPORT_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export type ReportOwner = Pick<ReportIdentity, "storageKey" | "mainSessionId" | "workerId" | "sessionId">;
export type ReportHello = ReportOwner & {
	instanceId: string;
	challenge: string;
	archive?: string;
	origin?: typeof REPORT_ORIGIN;
	handoff?: typeof REPORT_HANDOFF;
};
export type ReportReady = Pick<ReportHello, "archive" | "origin" | "handoff"> & { ready: true };

/** A task starts at a witnessed take, not when a report slot is allocated.
 * Only selectors cross this boundary; never retain an assignment or grant. */
export type ReportOrigin = Readonly<ReportOwner & {
	instanceId: string;
	taskId: string;
	firstReportId: string;
}>;

export function reportOrigin(identity: ReportIdentity, taskId: string): ReportOrigin {
	const { storageKey, mainSessionId, workerId, sessionId, instanceId, reportId } = identity;
	return Object.freeze({ storageKey, mainSessionId, workerId, sessionId, instanceId, taskId, firstReportId: reportId });
}

/** The batch is pinned to exact local source tokens. Only its selectors
 * cross the protected pipe, never the guards or the children's results. */
export interface ReportBatch {
	origin: ReportOrigin;
	previous: string;
	sequence: number;
	batchId: string;
}

export type HandoffRequest = ReportBatch & (
	| { kind: "request" }
	| { kind: "verified" | "withdraw"; challenge: string }
	| { kind: "taken" | "unused"; reportId: string }
);
export type HandoffReply = ReportBatch & (
	| { kind: "verify"; challenge: string; revision: number }
	| { kind: "grant"; challenge: string; grant: ReportGrant }
	| { kind: "confirmed"; reportId: string }
);

/** The card comes from the parent's WorkerQuestions registration, never
 * from parsing the instruction, an answer string or the last Ask result. */
export type ReportAnswer = { reportId: string; questionId: string };
export type ReportInstruction = {
	message: string;
	streamingBehavior: "steer" | "followUp";
} & ({ grant: ReportGrant; resume?: never } | { resume: ReportAnswer; grant?: never });
export type ReportReceipt = { kind: "branch"; challenge: string } | {
	kind: "unused" | "withdrawn" | "taken";
	/** Present only on a negotiated take of a new logical task. */
	taskId?: string;
	/** Actual take order, independent of RPC request and preflight order. */
	turn?: number;
	/** Explicit worker proof that no earlier ordinary reservation remains.
	 * Releases only local observations, never a durable registration. */
	drainedThrough?: number;
	id: string;
	reportId: string;
};

/** The existing managed launch authenticates the two pipe endpoints, not
 * a task. Neither the approval token nor the tree read capability travels
 * with a dispatch. Only a separately issued ReportGrant can write a result. */
export function reportLaunchKey(token: string): Buffer {
	return createHmac("sha256", token).update("christina:report:launch:v2").digest();
}

export function reportBindingKey(launch: Buffer, hello: ReportHello): Buffer {
	return createHmac("sha256", launch).update("christina:report:binding:v2:").update(JSON.stringify(hello)).digest();
}

/** Only the RPC reader may open a frame. Even a diagnostic copy of the raw
 * pipe must not expose the report key, the mailbox pins or an Ask answer. */
export function protect(key: Buffer, purpose: string, value: object): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(purpose));
	const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function openFrame(key: Buffer, purpose: string, encoded: unknown): unknown {
	if (typeof encoded !== "string") throw new Error("Missing private report frame.");
	const frame = Buffer.from(encoded, "base64url");
	if (frame.length <= 28 || frame.toString("base64url") !== encoded) throw new Error("Invalid private report frame.");
	const decipher = createDecipheriv("aes-256-gcm", key, frame.subarray(0, 12));
	decipher.setAAD(Buffer.from(purpose));
	decipher.setAuthTag(frame.subarray(12, 28));
	const body = Buffer.concat([decipher.update(frame.subarray(28)), decipher.final()]);
	return JSON.parse(body.toString("utf8"));
}
