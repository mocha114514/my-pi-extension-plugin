import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { t } from "../shared/i18n/index.ts";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getCacheDir } from "../shared/paths.ts";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type TurnEndEvent,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { parseDays } from "./data.ts";
import { UsageLedger } from "./ledger/manager.ts";
import { PriceSync } from "./pricing/sync.ts";
import { priceActions, refreshPrices } from "./pricing/prices.ts";
import { currentOwner } from "./process/index.ts";
import { Recorder, UncertainUsageWrite } from "./ledger/recorder.ts";
import { SessionUsageHistory, SessionUsageRecorder } from "./session-usage.ts";
import type { Owner, UsageRow } from "./types.ts";
import { UsageJob, UsageUI } from "./ui/controller.ts";

/** Publish a recorder only after its header is durable. A listener without a recorder has no owner. */
export async function startUsageRecorder(
	root: string,
	owner: Owner,
	sync: Pick<PriceSync, "start" | "stopReceiver">,
	onReceiverFailure: () => void,
): Promise<Recorder> {
	const endpoint = await sync.start().catch(async () => {
		await sync.stopReceiver();
		onReceiverFailure();
		return undefined;
	});
	try {
		const recorder = new Recorder(root, owner, undefined, endpoint);
		await recorder.start();
		return recorder;
	} catch (error) {
		if (endpoint) await sync.stopReceiver();
		throw error;
	}
}

export default function usageExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("usage")) return;
	const root = join(getCacheDir(), "usage");
	const modelsFile = join(getAgentDir(), "models.json");
	let activeContext: ExtensionContext | undefined;
	const sync = new PriceSync(root, modelsFile, async () => {
		if (!activeContext) throw new Error("No active context for price refresh");
		await refreshPrices(pi, activeContext);
	});
	const ui = new UsageUI(ctx => priceActions(modelsFile, ctx, sync, pi));
	let recorder: Recorder | undefined;
	let starting: Promise<void> | undefined;
	let job: UsageJob | undefined;
	let stopped = false;
	const history = new SessionUsageHistory();
	// Owned by this extension instance, not the panel: a closed panel can still
	// finish in the background. Never pass this signal to recording or the ledger.
	const historyLifetime = new AbortController();
	const samples = new SessionUsageRecorder();
	let sampling: ReturnType<typeof setInterval> | undefined;
	let sampledWrites = Promise.resolve();

	type Manager = ExtensionContext["sessionManager"];
	let unregister: (() => void) | undefined;

	// A runner may start work before its UI is bound. Keep one subscription
	// per instance, not one per event context or per bindExtensions call.
	function attach(ctx: ExtensionContext): Manager {
		const manager = ctx.sessionManager;
		activeContext = ctx;
		unregister ??= registerSessionResourceCleanup(id => {
			if (id !== undefined && id !== manager.getSessionId()) return;
			// Pi 1.11 invalidates only the disposing runner before broadcasting.
			// This getter checks liveness without reading credentials or models.
			try {
				void ctx.modelRegistry;
				return;
			} catch (error) {
				if (!(error instanceof Error) || !error.message.startsWith("This extension ctx is stale after session replacement or reload.")) throw error;
			}
			activeContext = undefined;
			// Direct AgentSession.dispose() is synchronous; the final drain is not.
			void retire(manager, false).catch(error => console.error(error));
		});
		return manager;
	}

	function notify(message: string, level: "warning" | "error") {
		if (activeContext) activeContext.ui.notify(message, level);
		else console.error(message); // No live UI after direct disposal.
	}

	const start = () => {
		starting ??= (async () => {
			// Only a quarantined writer can leave a recorder without a startup
			// promise. Retire its listener before publishing a fresh source.
			if (recorder) {
				await recorder.close();
				await sync.stopReceiver();
				recorder = undefined;
			}
			recorder = await startUsageRecorder(root, await currentOwner(), sync, () => {
				notify(t("usage.receiverFailed"), "warning");
			});
		})().catch(error => { starting = undefined; throw error; });
		return starting;
	};

	const sampleEntries = (
		manager: Manager,
		boundary?: TurnEndEvent | "retire" | "report",
	): Promise<void> => {
		if (stopped) return sampledWrites;
		const append = async (row: UsageRow) => {
			await start();
			if (!recorder) throw new Error("Usage recorder did not start");
			try {
				await recorder.append(row);
			} catch (error) {
				if (error instanceof UncertainUsageWrite) starting = undefined;
				throw error;
			}
		};
		const write = typeof boundary === "object"
			? samples.recordTurn(manager, append, boundary)
			: samples.record(manager, append, boundary === "retire");
		// A report must fail instead of authorizing edits against a partial ledger.
		if (boundary === "report") {
			return write.then(() => samples.assertComplete(manager));
		}
		sampledWrites = write.catch((error) => {
			notify(t("usage.recordFailed", { error: String(error) }), "error");
		});
		return sampledWrites;
	};

	pi.on("session_start", async (event, ctx) => {
		// Snapshot before asynchronous startup so entries already in a resumed file are not billed again.
		const manager = attach(ctx);
		samples.observe(manager, event.reason === "fork");
		try {
			await start();
			await sampleEntries(manager);
			// Startup can finish after a direct disposal or a concurrent UI rebind.
			if (stopped) return;
			clearInterval(sampling);
			if (!manager.getSessionFile()) {
				// Standalone usage, such as cache warming, may be appended while the session is idle.
				sampling = setInterval(() => {
					if (!stopped && samples.shouldPoll(manager)) void sampleEntries(manager);
				}, 1000);
				sampling.unref();
			}
		} catch (error) {
			notify(t("usage.initFailed", { error: String(error) }), "error");
		}
	});

	// Only turn_end supplies the persisted IDs. Other boundaries reconcile the whole log.
	pi.on("turn_end", (event, ctx) => sampleEntries(attach(ctx), event));
	pi.on("agent_settled", (_event, ctx) => sampleEntries(attach(ctx)));
	pi.on("session_compact", (_event, ctx) => sampleEntries(attach(ctx)));
	pi.on("session_tree", (_event, ctx) => sampleEntries(attach(ctx)));

	// Only session_before_fork knows the selected entry. Shutdown confirms the
	// fork and identifies its unique destination, even before the first flush.
	let forkEntryId: string | undefined;
	pi.on("session_before_fork", ({ entryId }) => {
		forkEntryId = entryId;
	});

	async function retire(manager: Manager, reload: boolean): Promise<void> {
		if (stopped) return;
		unregister?.();
		clearInterval(sampling);
		// Capture the final snapshot synchronously, before the manager can be reused.
		const finalWrite = sampleEntries(manager, reload ? undefined : "retire");
		stopped = true;
		ui.dispose();
		historyLifetime.abort();
		await starting?.catch(() => {});
		await finalWrite;
		await ui.settled();
		try {
			await sync.close();
		} finally {
			await job?.promise;
			await recorder?.close();
		}
	}

	pi.on("session_shutdown", (event, ctx) => {
		const manager = ctx.sessionManager;
		if (event.reason === "fork" && event.targetSessionFile && forkEntryId) {
			samples.handoffFork(manager, forkEntryId, event.targetSessionFile);
		}
		return retire(manager, event.reason === "reload");
	});

	pi.registerCommand("m-usg", {
		description: t("usage.description"),
		getArgumentCompletions: (prefix) => {
			const values = ["7", "14", "30", "all"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return values.length ? values : null;
		},
		handler: async (args, ctx) => {
			try {
				if (ctx.mode !== "tui" || !ctx.hasUI) {
					ctx.ui.notify(t("usage.requiresUI"), "warning");
					return;
				}
				const days = parseDays(args);
				if (!job || job.complete) {
					const manager = attach(ctx);
					job = new UsageJob(
						new UsageLedger(root),
						start().then(async () => {
							await sampleEntries(manager, "report");
							await recorder?.flush();
						}),
						(timeZone) => history.collect(manager, timeZone, historyLifetime.signal),
					);
					ui.watch(job, ctx);
				}
				await ui.show(job, ctx, days);
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});
}
