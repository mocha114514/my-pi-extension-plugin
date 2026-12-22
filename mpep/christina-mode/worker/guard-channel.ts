import { randomUUID } from "node:crypto";
import { isPluginEnabled } from "../../manager/preferences.ts";

export const GUARD_TOKEN_ENV = "MPEP_CHRISTINA_GUARD_TOKEN";
export const GUARD_NOTICE = "mpep:christina-guard:v1:";

/** New for each launch. A get_state reply alone never grants admission. */
export class WorkerGuardChannel {
	readonly token = randomUUID();
	private generation = 0;
	private phase: "initial" | "loading" | "ready" | "invalid" = "initial";
	private readonly initial: boolean;

	constructor(private readonly enabled = () => isPluginEnabled("delete-guard")) {
		this.initial = enabled();
	}

	get ready(): boolean { return this.phase === "ready"; }

	receive(message: string): boolean {
		if (!message.startsWith(GUARD_NOTICE)) return false;
		const prefix = GUARD_NOTICE + this.token + ":";
		if (!message.startsWith(prefix) || this.phase === "invalid") return true;
		try {
			const { phase, generation, guard } = JSON.parse(message.slice(prefix.length));
			if (phase === "loading" && generation === this.generation + 1 && this.phase !== "loading") {
				this.generation = generation;
				this.phase = "loading";
				return true;
			}
			if (phase === "ready" && this.phase === "loading" && generation === this.generation &&
				guard === ((generation === 1 ? this.initial : this.enabled()) ? "registered" : "disabled")) {
				this.phase = "ready";
				return true;
			}
		} catch { /* A malformed current-launch frame revokes any prior proof. */ }
		this.phase = "invalid";
		return true;
	}
}
