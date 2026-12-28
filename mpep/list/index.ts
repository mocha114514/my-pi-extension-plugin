import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { CompactionCursor } from "../shared/compaction-request.ts";
import { t } from "../shared/i18n/index.ts";
import { filterBranchSnapshots, ListCompaction } from "./compaction.ts";
import { LIST_STATE_ENTRY, ListStore } from "./store.ts";
import { registerListTools } from "./tools.ts";
import { installListWidget, type ListWidget } from "./widget.ts";

export default function listExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("list")) return;
	let phase: "active" | "detached" | "retired" = "active";
	let binding: { manager: ExtensionContext["sessionManager"]; id: string; store: ListStore } | undefined;
	let widget: ListWidget | undefined;
	const compaction = new ListCompaction(pi);

	const boundStore = (ctx: ExtensionContext) =>
		binding?.manager === ctx.sessionManager && binding.id === ctx.sessionManager.getSessionId()
			? binding.store : undefined;

	const report = (ctx: ExtensionContext, error: unknown) => {
		// Never project the previous binding's list after a failed restore.
		compaction.reset();
		ctx.ui.notify(t("list.restoreFailed", {
			error: error instanceof Error ? error.message : String(error),
		}), "error");
	};

	const cursor = new CompactionCursor();
	const restoreBranch = (ctx: ExtensionContext, store: ListStore) => {
		cursor.bind(ctx);
		try {
			compaction.restore(ctx, store.read());
			widget?.changed();
		} catch (error) {
			report(ctx, error);
		}
	};

	const bind = (ctx: ExtensionContext, reload = false): ListStore => {
		widget?.dispose();
		widget = undefined;
		let store = reload ? undefined : boundStore(ctx);
		if (!store) {
			const manager = ctx.sessionManager;
			store = new ListStore(
				state => pi.appendEntry(LIST_STATE_ENTRY, state),
				state => {
					compaction.onListChanged(state);
					widget?.changed();
				},
			);
			binding = { manager, id: manager.getSessionId(), store };
			store.restore(manager);
			restoreBranch(ctx, store);
		}
		// Pi's ctx.ui is a live getter. Disposal must remove the widget from
		// the UI that installed it, not from a newly bound SDK frontend.
		const owner: ExtensionContext = Object.create(ctx, { ui: { value: ctx.ui } });
		widget = installListWidget(owner, listNumber => {
			try { return store.read(listNumber); }
			catch { return undefined; }
		}, () => {
			try { return store.count; }
			catch { return 0; }
		});
		return store;
	};

	const getStore = (ctx: ExtensionContext): ListStore => {
		if (phase !== "active") throw new Error("The checklist extension is no longer active.");
		return boundStore(ctx) ?? bind(ctx);
	};

	registerListTools(pi, getStore);
	pi.registerCommand("m-list", {
		description: t("list.command"),
		async handler(_args, ctx) {
			getStore(ctx);
			if (!ctx.hasUI || ctx.mode !== "tui") {
				ctx.ui.notify(t("list.requiresUI"), "warning");
				return;
			}
			widget?.toggle("keyboard");
		},
	});

	pi.on("session_start", (event, ctx) => {
		if (phase === "retired") return;
		phase = "active";
		bind(ctx, event.reason === "reload");
	});
	pi.on("session_before_tree", ({ preparation }, ctx) => {
		if (phase !== "active" || !preparation.userWantsSummary) return;
		const store = boundStore(ctx);
		if (store) filterBranchSnapshots(preparation.entriesToSummarize, store);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (phase !== "active") return;
		const store = boundStore(ctx);
		if (store) restoreBranch(ctx, store);
		else bind(ctx);
	});

	// A boundary handoff can immediately continue OR go idle. Check both paths
	// before projecting or retrying delivery of the previous snapshot.
	const observeCompaction = (ctx: ExtensionContext) => {
		const current = getStore(ctx);
		const id = cursor.take(ctx);
		if (!id) return;
		try {
			compaction.afterCompaction(id, current.read(), ctx);
			widget?.changed();
		} catch (error) {
			report(ctx, error);
		}
	};
	pi.on("session_before_compact", ({ preparation }) => {
		if (phase !== "active") return;
		preparation.messagesToSummarize = preparation.messagesToSummarize.filter(message => !compaction.isStale(message));
		preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter(message => !compaction.isStale(message));
	});
	pi.on("session_compact", (_event, ctx) => {
		if (phase === "active") observeCompaction(ctx);
	});
	pi.on("context", (event, ctx) => {
		if (phase !== "active") return;
		observeCompaction(ctx);
		return { messages: compaction.project(event.messages) };
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (phase !== "active") return;
		observeCompaction(ctx);
		compaction.onSettled(ctx);
	});
	pi.on("session_shutdown", ({ reason }) => {
		if (phase === "retired") return;
		// A replacement session can reuse the factory. A retired generation
		// must not accept another session_start, even with the same manager.
		phase = reason === "reload" || reason === "quit" ? "retired" : "detached";
		binding = undefined;
		compaction.reset();
		widget?.dispose();
		widget = undefined;
	});
}
