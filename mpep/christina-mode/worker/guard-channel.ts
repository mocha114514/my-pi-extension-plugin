import { randomUUID } from "node:crypto";
import { isPluginEnabled } from "../../manager/preferences.ts";
import { openSupplement } from "./report-channel.ts";

export const GUARD_TOKEN_ENV = "MPEP_CHRISTINA_GUARD_TOKEN";
export const GUARD_NOTICE = "mpep:christina-guard:v1:";

export type GuardAdmission = "registered" | "disabled" | "loading" | "invalid" | "restart";

/** Check dispatch admission, never classify RPC prompts or approval replies by their payload. */
export function requireGuardAdmission(id: string, admission: GuardAdmission | undefined): void {
	if (admission === "registered") return;
	if (admission === "loading") {
		throw new Error(`Deletion approval is being verified for '${id}'. Wait for the handshake before dispatch; if it fails, a safe restart is required.`);
	}
	const reason = admission === "invalid" ? "The approval channel is invalid. A safe restart is blocked until the original process has exited."
		: "A safe restart is required after work settles and pending approvals are resolved.";
	throw new Error(`Cannot verify enabled deletion approval for '${id}'. ${reason} ` +
		`Use christina_control({ action: "restart", workerId: ${JSON.stringify(id)} }) when safe. Do not automatically resend.`);
}

/** New for each launch. A get_state reply alone never grants admission. */
export class WorkerGuardChannel {
	readonly token = randomUUID();
	private generation = 0;
	private phase: "initial" | "loading" | "ready" | "invalid" = "initial";
	private readonly initial: boolean;
	private guard?: "registered" | "disabled";
	private required = false;
	private restartRequired = false;
	private reports = false;
	private lastSupplement = 0;

	constructor(private readonly enabled = () => isPluginEnabled("delete-guard")) {
		this.initial = enabled();
	}

	get ready(): boolean { return this.phase === "ready"; }
	// Once advertised, a loading or replaced runner is not a legacy peer.
	get offersReports(): boolean { return this.reports; }

	// A valid disabled handshake permits management, not proof of approval.
	// Once restricted, this launch cannot requalify by changing runners.
	setApprovalRequired(required: boolean): void {
		this.required = required;
		if (required && this.guard === "disabled") this.restartRequired = true;
	}

	get admission(): GuardAdmission {
		if (this.phase === "invalid") return "invalid";
		if (this.restartRequired) return "restart";
		return this.ready && this.guard ? this.guard : "loading";
	}

	readSupplement(title: string) {
		if (!this.ready) return;
		const frame = openSupplement(this.token, this.generation, title);
		if (!frame || frame.sequence <= this.lastSupplement) return;
		this.lastSupplement = frame.sequence;
		return frame;
	}

	receive(message: string): boolean {
		if (!message.startsWith(GUARD_NOTICE)) return false;
		const prefix = GUARD_NOTICE + this.token + ":";
		if (!message.startsWith(prefix) || this.phase === "invalid") return true;
		try {
			const { phase, generation, guard, reports } = JSON.parse(message.slice(prefix.length));
			if (phase === "loading" && generation === this.generation + 1 && this.phase !== "loading") {
				this.generation = generation;
				this.lastSupplement = 0;
				this.phase = "loading";
				return true;
			}
			if (phase === "ready" && this.phase === "loading" && generation === this.generation &&
				guard === ((generation === 1 ? this.initial : this.enabled()) ? "registered" : "disabled")) {
				this.phase = "ready";
				this.guard = guard;
				this.reports ||= reports === 2;
				if (this.required && guard === "disabled") this.restartRequired = true;
				return true;
			}
		} catch { /* A malformed current-launch frame revokes any prior proof. */ }
		this.phase = "invalid";
		return true;
	}
}
