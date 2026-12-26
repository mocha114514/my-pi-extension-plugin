import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { ReportGrant, ReportIdentity } from "../../storage/report-mailbox.ts";

export const REPORT_NOTICE = "mpep:christina-report:v1:";
export const REPORT_PROMPT = "mpep:christina-report:v1:prompt";

export type ReportOwner = Pick<ReportIdentity, "storageKey" | "mainSessionId" | "workerId" | "sessionId">;
export type ReportHello = ReportOwner & { instanceId: string; challenge: string };
export type ReportInstruction = {
	message: string;
	streamingBehavior: "steer" | "followUp";
} & ({ grant: ReportGrant; resume?: never } | { resume: string; grant?: never });
export type ReportReceipt = {
	kind: "unused" | "withdrawn" | "taken";
	id: string;
	reportId: string;
};

/** The existing managed launch authenticates the two pipe endpoints, not
 * a task. Neither the approval token nor the tree read capability travels
 * with a dispatch. Only a separately issued ReportGrant can write a result. */
export function reportLaunchKey(token: string): Buffer {
	return createHmac("sha256", token).update("christina:report:launch:v1").digest();
}

export function reportBindingKey(launch: Buffer, hello: ReportHello): Buffer {
	return createHmac("sha256", launch).update("christina:report:binding:v1:").update(JSON.stringify(hello)).digest();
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
