import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReportIdentity } from "../storage/report-mailbox.ts";
import type { ReportScope } from "../worker/reports/ownership.ts";
import { ReportDelivery } from "./report-delivery.ts";

const RETRY_MS = 500;
const MAX_PER_TICK = 8;

interface RecoveryPort {
	idle(): boolean;
	held(eventId: string): boolean;
	receive(identity: ReportIdentity, received: boolean): void;
}

/** One owner, one discovery pass. Only the foreground adds/removes tickets;
 * workers can finish an already registered file without a working pipe.
 * Rotate exact IDs so a torn, busy or parked publication cannot block others. */
export class ReportRecovery {
	readonly delivery: ReportDelivery;
	private readonly pending = new Set<string>();
	private readonly deferred = new Map<string, () => boolean>();
	private readonly unobserve: () => void;
	private timer?: ReturnType<typeof setTimeout>;
	private discovered = false;
	private readonly skippedBeforeDiscovery = new Set<string>();
	private stopped = false;

	constructor(
		manager: ExtensionContext["sessionManager"],
		private readonly scope: ReportScope,
		private readonly port: RecoveryPort,
	) {
		this.delivery = new ReportDelivery(manager, scope);
		this.unobserve = scope.inbox.observe((reportId, removed) => {
			if (removed) {
				this.pending.delete(reportId);
				this.deferred.delete(removed);
				this.delivery.forget(removed);
			} else this.pending.add(reportId);
			this.schedule();
		}, reportId => {
			// No receipt, cancellation or retirement: a fresh owner still discovers it.
			this.pending.delete(reportId);
			if (!this.discovered) this.skippedBeforeDiscovery.add(reportId);
			else if (!this.pending.size) this.schedule();
		});
		this.schedule(0);
	}

	dispose() {
		this.stopped = true;
		clearTimeout(this.timer);
		this.unobserve();
		this.delivery.dispose();
		this.pending.clear();
		this.skippedBeforeDiscovery.clear();
		this.deferred.clear();
	}

	defer(id: string, wake: () => void, retained: (callback: () => void) => boolean): () => void {
		// A new task can displace the original idle probe. Once recovery takes
		// over, its old callback must not deliver a second copy on a later run.
		const pending = () => retained(deliver);
		const deliver = () => {
			if (this.deferred.get(id) !== pending) return;
			this.deferred.delete(id);
			wake();
		};
		this.deferred.set(id, pending);
		return deliver;
	}

	private schedule(delay = RETRY_MS) {
		if (this.stopped || (this.discovered && !this.pending.size)) {
			clearTimeout(this.timer);
			this.timer = undefined;
		} else if (!this.timer) {
			this.timer = setTimeout(() => this.tick(), delay);
			this.timer.unref?.();
		}
	}

	private tick() {
		this.timer = undefined;
		try {
			if (this.stopped || !this.scope.current()) return;
			if (!this.discovered) {
				for (const id of this.scope.inbox.registeredIds()) {
					if (!this.skippedBeforeDiscovery.has(id)) this.pending.add(id);
				}
				this.skippedBeforeDiscovery.clear();
				this.discovered = true;
			}
			const count = Math.min(this.pending.size, MAX_PER_TICK);
			for (let i = 0; i < count; i++) {
				const id = this.pending.values().next().value;
				if (!id || !this.scope.current()) break;
				this.pending.delete(id);
				this.pending.add(id);
				try { this.recover(id); }
				catch { /* Keep this exact ticket for a later attempt. */ }
			}
		} catch { /* Discovery or owner verification is temporarily unavailable. */ }
		finally { this.schedule(); }
	}

	private recover(reportId: string) {
		const target = this.scope.inbox.recoveryTarget(reportId);
		// Only our observer proves retirement. A temporarily absent name
		// (including during a replacement) must not lose a known ticket.
		if (!target) return;
		const { identity, id, state, delivery } = target;
		if (state === "acknowledged" || state === "cancelled") {
			this.scope.inbox.acknowledge(identity);
			return;
		}
		if (state === "received") {
			if (delivery && this.delivery.confirm({ workerId: identity.workerId, id }, delivery)) return;
			// A crash may have discarded the idle-confirmation callback. Only a
			// still-retained wake or an actual foreground queue defers recovery.
			if (this.deferred.get(id)?.()) return;
			this.deferred.delete(id);
			if (!this.scope.attached() || this.port.held(id) || this.delivery.waiting(id, this.port.idle)) return;
		}
		this.port.receive(identity, state === "received");
	}
}
