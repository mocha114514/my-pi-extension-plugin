import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { cancelPanelPress } from "../../shared/editor/ask-list.ts";
import { t } from "../../shared/i18n/index.ts";
import { BtwPanel, type BtwPanelOptions } from "../ui/panel.ts";
import { BtwDock } from "./dock.ts";

const WIDGET_KEY = "mpep-btw-bridge";

export type BtwServices = Pick<BtwPanelOptions,
	"capture" | "copy" | "copyOnSelect" | "markdownTheme" | "transformers"
>;

interface Mount {
	readonly ui: ExtensionUIContext;
	services: BtwServices;
	dock?: BtwDock;
}

type Manager = ExtensionContext["sessionManager"];

/** The panel and its Pi editor can outlive a widget. Route their TUI calls to
 * the current mount only; never replace methods on Pi's shared TUI reference. */
function panelTui(current: () => BtwDock | undefined): TUI {
	return new Proxy({} as TUI, {
		get(_target, key) {
			const dock = current();
			if (key === "requestRender") return () => current()?.tui.requestRender();
			if (!dock) return undefined;
			if (key === "showOverlay") return dock.show.bind(dock);
			if (key === "terminal") return Object.create(dock.tui.terminal, { rows: { value: dock.rows } });
			const value = Reflect.get(dock.tui, key);
			return typeof value === "function" ? value.bind(dock.tui) : value;
		},
	});
}

/** One owner per runner. The future entry point supplies the current UI and
 * transport callbacks, not the main transcript or a model handle. */
export class BtwHost {
	private owner?: { manager: Manager; id: string; header: ReturnType<Manager["getHeader"]> };
	private mount?: Mount;
	private readonly panel: BtwPanel;
	private retired = false;

	constructor() {
		const current = () => this.mount;
		this.panel = new BtwPanel({
			tui: panelTui(() => current()?.dock),
			get theme() { return current()!.ui.theme; },
			get markdownTheme() { return current()?.services.markdownTheme; },
			get transformers() { return current()?.services.transformers; },
			get copyOnSelect() { return current()?.services.copyOnSelect; },
			label: key => t(`btw.panel.${key}`),
			capture: signal => current()?.services.capture(signal),
			copy: text => current()?.services.copy(text) ?? false,
			notify: message => current()?.ui.notify(message),
		});
	}

	get state() { return this.panel.state; }

	/** Ordinary UI rebinding keeps the pinned snapshot, live answer, editor and
	 * reading position. An equal session ID alone does not identify a session. */
	bind(ctx: ExtensionContext, services: BtwServices): void {
		if (this.retired) return;
		const manager = ctx.sessionManager;
		const id = manager.getSessionId();
		const header = manager.getHeader();
		if (this.owner?.manager !== manager || this.owner.id !== id || this.owner.header !== header) {
			this.reset();
			this.owner = { manager, id, header };
		}
		if (ctx.mode !== "tui" || !ctx.hasUI) return this.detach();
		// ctx.ui can be a live getter. Always unregister on the original UI.
		const ui = ctx.ui;
		this.panel.invalidate();
		if (this.mount?.ui === ui) {
			this.mount.services = services;
			this.mount.dock?.tui.requestRender();
			return;
		}
		const resume = this.panel.focused && this.state.open;
		this.detach();
		const mount: Mount = { ui, services };
		this.mount = mount;
		ui.setWidget(WIDGET_KEY, tui => {
			if (this.mount !== mount) return { render: () => [], invalidate() {} };
			const dock = mount.dock = new BtwDock(tui, this.panel, ui);
			if (resume) void dock.toggle();
			return {
				render: () => dock.render(),
				invalidate: () => { if (this.mount === mount) this.panel.invalidate(); },
				dispose: () => this.unmount(mount),
			};
		});
	}

	private unmount(mount: Mount): void {
		if (this.mount !== mount) return;
		this.mount = undefined;
		mount.dock?.dispose();
	}

	private detach(): void {
		const mount = this.mount;
		if (!mount) return;
		this.unmount(mount);
		mount.ui.setWidget(WIDGET_KEY, undefined);
	}

	async toggle(): Promise<void> { await this.mount?.dock?.toggle(); }

	/** Only a committed tree change needs an explicit reset. */
	reset(): void {
		if (this.mount?.dock) cancelPanelPress(this.mount.dock.tui);
		this.panel.reset();
	}

	/** A real reload or shutdown retires this owner permanently. */
	dispose(): void {
		if (this.retired) return;
		this.retired = true;
		this.detach();
		this.owner = undefined;
		this.panel.dispose();
	}
}
