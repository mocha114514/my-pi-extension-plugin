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
import { loadPrices, refreshPrices, savePrices } from "./pricing/prices.ts";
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
		if (activeContext) await refreshPrices(pi, activeContext);
	});
	const ui = new UsageUI((ctx) => ({
		load: (target) => loadPrices(modelsFile, target, ctx.modelRegistry),
		save: async (target, prices, revision) => {
			await savePrices(modelsFile, target, prices, ctx.modelRegistry, revision);
			try {
				await sync.refreshLocal();
			} finally {
				sync.notifyPeers((count) =>
					ctx.ui.notify(t("usage.peerRefreshFailed", { count }), "warning"),
				);
			}
		},
	}));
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

	const start = (ctx: ExtensionContext) => {
		activeContext = ctx;
		starting ??= (async () => {
			// Only a quarantined writer can leave a recorder without a startup
			// promise. Retire its listener before publishing a fresh source.
			if (recorder) {
				await recorder.close();
				await sync.stopReceiver();
				recorder = undefined;
			}
			recorder = await startUsageRecorder(root, await currentOwner(), sync, () => {
				ctx.ui.notify(t("usage.receiverFailed"), "warning");
			});
		})().catch(error => { starting = undefined; throw error; });
		return starting;
	};

	const sampleEntries = (
		ctx: ExtensionContext,
		boundary?: TurnEndEvent | "retire" | "report",
	): Promise<void> => {
		if (stopped) return sampledWrites;
		const append = async (row: UsageRow) => {
			await start(ctx);
			if (!recorder) throw new Error("Usage recorder did not start");
			try {
				await recorder.append(row);
			} catch (error) {
				if (error instanceof UncertainUsageWrite) starting = undefined;
				throw error;
			}
		};
		const write = typeof boundary === "object"
			? samples.recordTurn(ctx.sessionManager, append, boundary)
			: samples.record(ctx.sessionManager, append, boundary === "retire");
		// A report must fail instead of authorizing edits against a partial ledger.
		if (boundary === "report") {
			const manager = ctx.sessionManager;
			return write.then(() => samples.assertComplete(manager));
		}
		sampledWrites = write.catch((error) => {
			ctx.ui.notify(t("usage.recordFailed", { error: String(error) }), "error");
		});
		return sampledWrites;
	};

	pi.on("session_start", async (event, ctx) => {
		// Snapshot before asynchronous startup so entries already in a resumed file are not billed again.
		samples.observe(ctx.sessionManager, event.reason === "fork");
		try {
			await start(ctx);
			clearInterval(sampling);
			await sampleEntries(ctx);
			if (!ctx.sessionManager.getSessionFile()) {
				// Standalone usage, such as cache warming, may be appended while the session is idle.
				sampling = setInterval(() => {
					if (!stopped && samples.shouldPoll(ctx.sessionManager)) void sampleEntries(ctx);
				}, 1000);
				sampling.unref();
			}
		} catch (error) {
			ctx.ui.notify(t("usage.initFailed", { error: String(error) }), "error");
		}
	});

	// Only turn_end supplies the persisted IDs. Other boundaries reconcile the whole log.
	pi.on("turn_end", (event, ctx) => sampleEntries(ctx, event));
	pi.on("agent_settled", (_event, ctx) => sampleEntries(ctx));
	pi.on("session_compact", (_event, ctx) => sampleEntries(ctx));
	pi.on("session_tree", (_event, ctx) => sampleEntries(ctx));

	// Only session_before_fork knows the selected entry. Shutdown confirms the
	// fork and identifies its unique destination, even before the first flush.
	let forkEntryId: string | undefined;
	pi.on("session_before_fork", ({ entryId }) => {
		forkEntryId = entryId;
	});

	pi.on("session_shutdown", async (event, ctx) => {
		clearInterval(sampling);
		if (event.reason === "fork" && event.targetSessionFile && forkEntryId) {
			samples.handoffFork(ctx.sessionManager, forkEntryId, event.targetSessionFile);
		}
		const finalWrite = sampleEntries(ctx, event.reason === "reload" ? undefined : "retire");
		stopped = true;
		ui.dispose();
		historyLifetime.abort();
		await starting?.catch(() => {});
		await finalWrite;
		await ui.settled();
		await sync.close();
		await job?.promise;
		await recorder?.close();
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
					job = new UsageJob(
						new UsageLedger(root),
						start(ctx).then(async () => {
							await sampleEntries(ctx, "report");
							await recorder?.flush();
						}),
						(timeZone) => history.collect(ctx.sessionManager, timeZone, historyLifetime.signal),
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
