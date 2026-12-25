import type { ContextEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const WARNING_TYPE = "compact-forewarn-reminder";
export const WARNING_HEADER = "This is an automated notice injected by the local environment (compact-forewarn extension), not a message from the user.";

function isWarning(content: unknown): content is string {
	return typeof content === "string" && content.startsWith(`<system-reminder>\n${WARNING_HEADER}\n`);
}

/** A steer may be issued before a compaction and enter the log *after* it.
 * Stamp its issuing cycle, not the time at which Pi drains the queue. */
export class WarningCycles {
	private current: string | null = null;
	private readonly previous = new Set<string | null>();
	private readonly legacy = new Map<number, Set<string>>();

	bind(ctx: ExtensionContext): void {
		this.current = null;
		this.previous.clear();
		this.legacy.clear();
		const branch = ctx.sessionManager.getBranch();
		const last = branch.findLastIndex(entry => entry.type === "compaction");
		if (last < 0) return;

		for (const [index, entry] of branch.entries()) {
			if (entry.type === "compaction") {
				this.previous.add(this.current);
				this.current = entry.id;
			} else if (entry.type === "custom_message" && entry.customType === WARNING_TYPE &&
				entry.display === false && entry.details === undefined && isWarning(entry.content)) {
				// Legacy notices have no cycle tag. Match the exact persisted text and
				// projected timestamp. An indistinguishable newer copy wins any tie.
				const timestamp = Date.parse(entry.timestamp);
				if (!Number.isFinite(timestamp)) continue;
				if (index < last) {
					const contents = this.legacy.get(timestamp) ?? new Set<string>();
					contents.add(entry.content);
					this.legacy.set(timestamp, contents);
				} else {
					this.legacy.get(timestamp)?.delete(entry.content);
				}
			}
		}
	}

	details() {
		return { forewarnVersion: 1, compactionId: this.current };
	}

	/** A display marker proves only that we tried to send. Recover from a
	 * visible v1 message in the selected cycle, never matching prose alone. */
	hasCurrent(ctx: ExtensionContext): boolean {
		return ctx.sessionManager.buildSessionProjection().messages.some(message => {
			if (message.role !== "custom" || message.customType !== WARNING_TYPE ||
				message.display !== false || !isWarning(message.content)) return false;
			const details = message.details;
			return !!details && typeof details === "object" && "forewarnVersion" in details &&
				details.forewarnVersion === 1 && "compactionId" in details && details.compactionId === this.current;
		});
	}

	obsolete(message: ContextEvent["messages"][number]): boolean {
		if (!this.previous.size || message.role !== "custom" || message.customType !== WARNING_TYPE ||
			message.display !== false || !isWarning(message.content)) return false;
		const details = message.details;
		if (details === undefined) return this.legacy.get(message.timestamp)?.has(message.content) === true;
		if (!details || typeof details !== "object" || !("forewarnVersion" in details) ||
			details.forewarnVersion !== 1 || !("compactionId" in details)) return false;
		const id = details.compactionId;
		return (id === null || typeof id === "string") && this.previous.has(id);
	}
}
