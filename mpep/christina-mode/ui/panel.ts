/**
 * Centered interactive modal panel for controlling christina-mode.
 *
 * Opened from the editor badge or its shared interaction shortcut. Keeps
 * two controls:
 *   1. Current session christina mode (one-way latch: once enabled in a session,
 *      it stays locked on and cannot be turned off to preserve prompt cache
 *      stability and context continuity).
 *   2. Long-term default for new sessions (persisted to preferences.json;
 *      never alters the currently open window's christina mode state).
 * The roster scrolls independently so it cannot push those controls offscreen.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getLocale, t } from "../../shared/i18n/index.ts";
import { readPanelNavigation } from "../../shared/interaction/navigation.ts";
import { hitsPopupClose, panelFrame as box, popupBorder } from "../../shared/panel-frame.ts";
import { activeRoster, formatChristinaRosterRow } from "./roster-format.ts";
import type { ChristinaRosterRow } from "../roster/types.ts";

// This order governs both dispatch and which action gets to advertise a key.
const PANEL_ACTIONS = ["cancel", "up", "down", "confirm", "pageUp", "pageDown"] as const;
type PanelAction = (typeof PANEL_ACTIONS)[number];
export type PanelKey = `tui.select.${PanelAction}`;

export interface ChristinaModePanelOptions {
	theme: Pick<Theme, "fg" | "bold">;
	rows(): number;
	maxHeight?(): number;
	matches?(data: string, action: PanelKey): boolean;
	getKeys?(action: PanelKey): readonly KeyId[];
	/** Read the current renderer state, including after a terminal-mode change. */
	getInputHost?(): Pick<TUI, "mode" | "onDebug">;
	getSessionEnabled(): boolean;
	getDefaultEnabled(): boolean;
	isBusy(): boolean;
	readRoster?(): readonly ChristinaRosterRow[];
	onToggleSession(next: boolean): void;
	onToggleDefault(next: boolean): void;
	close(): void;
}

const OPTION_COUNT = 2; // Current session and long-term default.
const DEFAULT_KEYS = {
	"tui.select.up": Key.up,
	"tui.select.down": Key.down,
	"tui.select.pageUp": Key.pageUp,
	"tui.select.pageDown": Key.pageDown,
	"tui.select.confirm": Key.enter,
	"tui.select.cancel": Key.escape,
} satisfies Record<PanelKey, KeyId>;
const CLOSE_KEYS = [Key.ctrl("c")] as const;
const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
const SHORT_KEYS: Record<string, string> = { up: "↑", down: "↓", pageup: "PgUp", pagedown: "PgDn", escape: "Esc" };

function panelKeyIdentity(key: KeyId): { id: string; label: string } | undefined {
	// Pi's matchesKey ignores case and modifier order, but a literal plus is
	// also a valid base key. Consume modifier prefixes, not every plus sign.
	let base = key.toLowerCase();
	const modifiers = new Set<(typeof MODIFIERS)[number]>();
	for (;;) {
		const modifier = MODIFIERS.find(part => base.startsWith(`${part}+`));
		if (!modifier) break;
		if (modifiers.has(modifier)) return undefined;
		modifiers.add(modifier);
		base = base.slice(modifier.length + 1);
	}
	if (!base || (base.includes("+") && base !== "+")) return undefined;
	if (base === "return") base = "enter";
	if (base === "esc") base = "escape";
	const parts = [...MODIFIERS.filter(modifier => modifiers.has(modifier)), base];
	return {
		id: parts.join("+"),
		label: parts.map(part => SHORT_KEYS[part] ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+"),
	};
}

export class ChristinaModePanel implements Component {
	private selectedIndex = 0;
	private hitRows = new Map<number, number>();
	private titleWidth = 0;
	private contentLeft = 0;
	private contentRight = 0;
	// A preview is read-only. Save the settings scroll position independently
	// so returning never moves the selected toggle or its accompanying list.
	private settingsOffset?: number;
	private rosterOffset = 0;
	private rosterMaxOffset = 0;
	private rosterPage = 1;
	private closed = false;
	private readonly options: ChristinaModePanelOptions;

	constructor(options: ChristinaModePanelOptions) {
		this.options = options;
		// When christina mode is already locked on for this session, focus the
		// long-term default toggle initially while still allowing navigation to
		// row 0 to read its locked status note.
		if (options.getSessionEnabled()) {
			this.selectedIndex = 1;
		}
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (this.closed || isKeyRelease(data) || data.includes("\x1b[200~")) return;
		if (this.settingsOffset !== undefined) {
			this.handlePreviewInput(data, this.settingsOffset);
			return;
		}
		const matches = (action: PanelKey): boolean => {
			if (this.options.matches) return this.options.matches(data, action);
			try {
				return getKeybindings().matches(data, action);
			} catch {
				return matchesKey(data, DEFAULT_KEYS[action]);
			}
		};
		// Dispatch configured host keybindings and dedicated close shortcuts
		// BEFORE optional literal aliases (`j`, `k`, `q`) so remapping e.g.
		// Up->`j` / Down->`k` or Cancel works as configured.
		const action = CLOSE_KEYS.some(key => matchesKey(data, key))
			? "cancel"
			: PANEL_ACTIONS.find(key => matches(`tui.select.${key}`));
		if (isKeyRepeat(data) && (action === "cancel" || action === "confirm" || (!action && matchesKey(data, Key.space)))) {
			return;
		}
		switch (action) {
			case "cancel":
				this.close();
				return;
			case "up":
				this.selectedIndex = (this.selectedIndex + OPTION_COUNT - 1) % OPTION_COUNT;
				return;
			case "down":
				this.selectedIndex = (this.selectedIndex + 1) % OPTION_COUNT;
				return;
			case "confirm":
				this.activate();
				return;
			case "pageUp":
				this.scrollRoster(-this.rosterPage);
				return;
			case "pageDown":
				this.scrollRoster(this.rosterPage);
				return;
		}
		if (matchesKey(data, Key.space) || data === "\n") {
			this.activate();
		} else if (matchesKey(data, Key.right) && this.options.getSessionEnabled() && this.options.readRoster) {
			this.settingsOffset = this.rosterOffset;
			this.rosterOffset = 0;
		} else if (matchesKey(data, Key.home)) {
			this.selectedIndex = 0;
		} else if (matchesKey(data, Key.end)) {
			this.selectedIndex = OPTION_COUNT - 1;
		} else if (data === "q" || data === "Q") {
			this.close();
		} else if (data === "k") {
			this.selectedIndex = (this.selectedIndex + OPTION_COUNT - 1) % OPTION_COUNT;
		} else if (data === "j") {
			this.selectedIndex = (this.selectedIndex + 1) % OPTION_COUNT;
		}
	}

	/** The preview shares the popup root but does not yield focus to shortcuts. */
	get acceptsShortcut(): boolean {
		return !this.closed && this.settingsOffset === undefined;
	}

	private handlePreviewInput(data: string, returnOffset: number): void {
		const nav = readPanelNavigation(data);
		const cancel = matchesKey(data, Key.ctrl("c")) || (!nav && (data === "q" || data === "Q"));
		if (nav === "cancel" || nav === "left" || cancel) {
			this.rosterOffset = returnOffset;
			this.settingsOffset = undefined;
			return;
		}
		if (nav === "up" || (!nav && data === "k")) this.scrollRoster(-1);
		else if (nav === "down" || (!nav && data === "j")) this.scrollRoster(1);
		else if (nav === "pageUp") this.scrollRoster(-this.rosterPage);
		else if (nav === "pageDown") this.scrollRoster(this.rosterPage);
		else if (nav === "home") this.rosterOffset = 0;
		else if (nav === "end") this.rosterOffset = this.rosterMaxOffset;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return { handled: true, render: false };
		if (event.type === "wheel" && this.rosterMaxOffset > 0 && !event.shift && !event.alt && !event.ctrl) {
			return { handled: true, render: this.scrollRoster(event.wheelDelta ?? 0) };
		}
		if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
		if (hitsPopupClose(this.titleWidth, event)) {
			if (event.type === "click") this.close();
			return { handled: true, focus: false, render: false };
		}
		// A click from the previous settings frame must not activate a hidden row.
		if (this.settingsOffset !== undefined) return { handled: true, render: false };
		const index =
			event.x >= this.contentLeft && event.x < this.contentRight
				? this.hitRows.get(event.y)
				: undefined;
		if (index === undefined) return undefined;
		if (event.type === "press") {
			return { handled: true, focus: true, render: false };
		}
		if (event.type === "click") {
			// Suppress multi-click continuations (`clickCount > 1`) unconditionally
			// so a double-click cannot activate a different row that shifted under
			// the pointer after the first click reflowed the modal.
			if ((event.clickCount ?? 1) > 1) {
				return { handled: true, render: false };
			}
			this.selectedIndex = index;
			this.activate();
			return { handled: true, focus: !this.closed, render: !this.closed };
		}
		return undefined;
	}

	render(width: number): string[] {
		this.hitRows.clear();
		this.titleWidth = 0;
		if (width <= 0) return [];

		const { theme } = this.options;
		const roster = this.options.readRoster?.();
		const terminalRows = Math.max(1, Math.trunc(this.options.rows()));
		// Match Pi's 80% overlay cap. On extremely short displays, move the
		// highlighted control into view instead of letting Pi clip actions.
		const maxLines = this.options.maxHeight?.() ?? Math.max(1, Math.floor(terminalRows * 80 / 100));
		if (this.settingsOffset !== undefined) return this.renderPreview(activeRoster(roster ?? []), width, maxLines);
		const actionRows = maxLines >= OPTION_COUNT + Number(roster !== undefined) ? OPTION_COUNT : 1;
		const rosterReserve = roster === undefined ? 0 : Math.min(
			maxLines - actionRows,
			!roster.length ? 1 : maxLines >= 12 ? 4 : maxLines >= 5 ? 2 : 1,
		);
		const controlBudget = maxLines - rosterReserve;
		// The roster heading lives in the divider, and shortcuts in the bottom edge.
		// Leave at least one extra line for a narrow one-way warning before framing.
		const frameRows = 2 + Number(roster !== undefined);
		const framed = width >= 12 && controlBudget >= OPTION_COUNT + frameRows + 1;
		const showTitle = controlBudget > actionRows;
		const innerWidth = Math.max(1, width - (framed ? 4 : 0));
		this.contentLeft = framed ? 1 : 0;
		this.contentRight = width - (framed ? 1 : 0);

		const border = (text: string) => theme.fg(box.color, text);
		const side = border(box.side);
		const frame = (text: string) => {
			const clipped = truncateToWidth(text, innerWidth, "…");
			return framed
				? `${side} ${clipped}${" ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)))} ${side}`
				: clipped;
		};
		// Compact frame without the 1-cell horizontal padding, used only when a
		// warning or empty roster needs both extra cells inside the box.
		const compactInteriorWidth = framed ? Math.max(1, width - 2) : innerWidth;
		const frameCompact = (text: string) => {
			const clipped = truncateToWidth(text, compactInteriorWidth, "…");
			return framed
				? `${side}${clipped}${" ".repeat(Math.max(0, compactInteriorWidth - visibleWidth(clipped)))}${side}`
				: clipped;
		};

		const on = t("manager.on");
		const off = t("manager.off");
		const stateWidth = Math.max(visibleWidth(on), visibleWidth(off));
		const busy = this.options.isBusy();

		const sessionEnabled = this.options.getSessionEnabled();
		const sessionTag = busy
			? t("christina.panel.updating")
			: sessionEnabled
				? t("christina.panel.sessionLocked")
				: t("christina.panel.sessionOneWayTag");
		const toggles = [
			{
				index: 0,
				enabled: sessionEnabled,
				locked: sessionEnabled,
				baseLabel: t(innerWidth < 22 ? "christina.panel.sessionShort" : "christina.panel.sessionToggle"),
				priorityTag: sessionTag,
				desc: sessionEnabled
					? t("christina.panel.sessionDescLocked")
					: t("christina.panel.sessionDesc"),
			},
			{
				index: 1,
				enabled: this.options.getDefaultEnabled(),
				locked: false,
				baseLabel: t(innerWidth < 22 ? "christina.panel.defaultShort" : "christina.panel.defaultToggle"),
				priorityTag: undefined as string | undefined,
				desc: t("christina.panel.defaultDesc"),
			},
		];

		const minimalBaseLines = actionRows + (framed ? frameRows : Number(showTitle));
		const spareRows = Math.max(0, controlBudget - minimalBaseLines);

		// Format a toggle heading so both the session label and critical trailing
		// tags (such as the irreversible-enable warning) remain readable on narrow
		// terminals. When the combined heading does not fit on one line, prefer a
		// dedicated tag row whenever a spare row is available instead of severely
		// abbreviating the session label; reclaim frame padding or wrap within
		// available rows if the terminal is narrower than the tag itself.
		const formatHeading = (
			prefix: string,
			badge: string,
			baseLabel: string,
			tag?: string,
		): { heading: string; extraTagLines: Array<{ text: string; compact?: boolean }> } => {
			const head = `${prefix}${badge} `;
			const label = `${head}${baseLabel}`;
			if (!tag) return { heading: label, extraTagLines: [] };
			const full = `${label} (${tag})`;
			if (visibleWidth(full) <= innerWidth) {
				return { heading: full, extraTagLines: [] };
			}
			if (spareRows >= 1) {
				const tagText = `(${tag})`;
				if (visibleWidth(tagText) + 2 <= innerWidth) {
					return { heading: label, extraTagLines: [{ text: `  ${tagText}` }] };
				}
				if (visibleWidth(tagText) <= innerWidth) {
					return { heading: label, extraTagLines: [{ text: tagText }] };
				}
				if (framed && visibleWidth(tagText) <= compactInteriorWidth) {
					return { heading: label, extraTagLines: [{ text: tagText, compact: true }] };
				}
				// Drop outer parentheses when the bare warning text fits cleanly on one
				// compact row (e.g. 20×9 where `cannot turn off` is 15 cells <= 16).
				if (visibleWidth(tag) <= compactInteriorWidth) {
					return {
						heading: label,
						extraTagLines: [{ text: tag, compact: framed && visibleWidth(tag) > innerWidth }],
					};
				}
				const wrapped = wrapTextWithAnsi(tag, compactInteriorWidth);
				if (wrapped.length <= spareRows) {
					return {
						heading: label,
						extraTagLines: wrapped.map((line) => ({ text: line, compact: framed })),
					};
				}
				const kept = wrapped.slice(0, spareRows);
				const overflow = wrapped.slice(spareRows).join(" ");
				kept[kept.length - 1] = truncateToWidth(
					`${kept[kept.length - 1]!} ${overflow}`,
					compactInteriorWidth,
					"…",
				);
				return {
					heading: label,
					extraTagLines: kept.map((line) => ({ text: line, compact: framed })),
				};
			}
			if (innerWidth < 22) return { heading: full, extraTagLines: [] };
			const suffix = ` (${tag})`;
			const labelBudget = innerWidth - visibleWidth(head) - visibleWidth(suffix);
			if (labelBudget >= 4) {
				return { heading: `${head}${truncateToWidth(baseLabel, labelBudget, "…")}${suffix}`, extraTagLines: [] };
			}
			const compactSuffix = `(${tag})`;
			const compactBudget = innerWidth - visibleWidth(head) - visibleWidth(compactSuffix);
			if (compactBudget >= 2) {
				return { heading: `${head}${truncateToWidth(baseLabel, compactBudget, "…")}${compactSuffix}`, extraTagLines: [] };
			}
			return { heading: `${head}${compactSuffix}`, extraTagLines: [] };
		};

		// Compute wrapped descriptions up front so we can gracefully degrade
		// spacing and descriptions without pushing the controls offscreen.
		const items = toggles.filter(({ index }) => actionRows > 1 || this.selectedIndex === index).map((item) => {
			const stateLabel = item.enabled ? on : off;
			const padState = " ".repeat(Math.max(0, stateWidth - visibleWidth(stateLabel)));
			// Keep the state and a recognizable control name on narrow rows.
			const badge = innerWidth >= 22
				? `[${item.enabled ? "✓" : " "} ${stateLabel}${padState}]`
				: innerWidth >= 12 ? stateLabel : item.enabled ? "✓" : "○";
			const prefix = this.selectedIndex === item.index ? "→ " : "  ";
			const indent = " ".repeat(Math.min(Math.max(0, innerWidth - 1), visibleWidth(prefix) + visibleWidth(badge) + 1));
			const descBudget = Math.max(1, innerWidth - indent.length);
			const formatted = formatHeading(prefix, badge, item.baseLabel, item.priorityTag);
			return {
				...item,
				heading: formatted.heading,
				extraTagLines: formatted.extraTagLines,
				indent,
				wrappedDesc: wrapTextWithAnsi(item.desc, descBudget),
				singleDesc: truncateToWidth(item.desc, descBudget, "…"),
			};
		});

		const extraTagLineCount = items.reduce((sum, item) => sum + item.extraTagLines.length, 0);
		const baseLines = minimalBaseLines + extraTagLineCount;
		const fullDescLines = items.reduce((sum, item) => sum + item.wrappedDesc.length, 0);
		const descMode = baseLines + fullDescLines <= controlBudget
			? "full"
			: baseLines + items.length <= controlBudget ? "single" : "none";
		const controlLines = baseLines + (descMode === "full" ? fullDescLines : descMode === "single" ? items.length : 0);
		const includeSpacer = items.length === 2 && controlLines < controlBudget;

		const lines: string[] = [];
		if (showTitle) {
			this.titleWidth = width;
			const title = t("christina.panel.title");
			lines.push(popupBorder(theme, width, "top", framed ? ` ${title} ` : title, { frameless: !framed }));
		}

		for (const item of items) {
			const selected = this.selectedIndex === item.index;
			const headingColor = selected ? "accent" : item.enabled ? "success" : "text";
			this.hitRows.set(lines.length, item.index);
			lines.push(frame(theme.fg(headingColor, item.heading)));
			for (const tagLine of item.extraTagLines) {
				this.hitRows.set(lines.length, item.index);
				lines.push(
					tagLine.compact
						? frameCompact(theme.fg(headingColor, tagLine.text))
						: frame(theme.fg(headingColor, tagLine.text)),
				);
			}

			if (descMode === "full") {
				for (const wrapped of item.wrappedDesc) {
					this.hitRows.set(lines.length, item.index);
					lines.push(frame(theme.fg(selected ? "text" : "dim", `${item.indent}${wrapped}`)));
				}
			} else if (descMode === "single") {
				this.hitRows.set(lines.length, item.index);
				lines.push(frame(theme.fg(selected ? "text" : "dim", `${item.indent}${item.singleDesc}`)));
			}
			if (item.index === 0 && includeSpacer) {
				lines.push(frame(""));
			}
		}

		if (roster !== undefined) {
			const height = maxLines - lines.length - (framed ? 2 : 0);
			const { heading, rows } = this.renderRoster(roster, innerWidth, height, framed);
			if (framed) {
				lines.push(popupBorder(theme, width, "divider", heading ? ` ${heading} ` : ""));
			} else if (heading) {
				lines.push(frame(theme.fg(box.labelColor, heading)));
			}
			const compactEmpty = roster.length === 0 && visibleWidth(rows[0] ?? "") > innerWidth;
			lines.push(...rows.map(compactEmpty ? frameCompact : frame));
		}

		if (framed) {
			const activeCount = sessionEnabled && roster ? activeRoster(roster).length : undefined;
			lines.push(popupBorder(theme, width, "bottom", this.shortcutHint(width - 2, activeCount)));
		}
		return lines;
	}

	private renderPreview(roster: readonly ChristinaRosterRow[], width: number, height: number): string[] {
		const { theme } = this.options;
		const framed = width >= 12 && height >= 3;
		const inner = framed ? width - 4 : width;
		const available = height - Number(height > 1) - Number(framed);
		const { heading, rows } = this.renderRoster(roster, inner, available, height > 1);
		if (height === 1) return rows.map(line => truncateToWidth(line, width, "…"));

		this.titleWidth = width;
		const title = heading ?? t("christina.roster.title", { count: roster.length });
		const lines = [popupBorder(theme, width, "top", ` ${title} `, { frameless: !framed })];
		const side = theme.fg(box.color, box.side);
		for (const row of rows) {
			const text = truncateToWidth(row, inner, "…");
			const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
			lines.push(framed ? `${side} ${text}${pad} ${side}` : text);
		}
		if (framed) {
			const keys = this.keyLabels();
			const back = [keys.back, keys.cancel].filter(Boolean).join("/");
			lines.push(popupBorder(theme, width, "bottom", ` ${back} ${t("christina.panel.title")} `));
		}
		return lines;
	}

	private shortcutHint(room: number, activeCount?: number): string {
		const keys = this.keyLabels();
		const zh = getLocale() === "zh-CN";
		const select = [keys.up, keys.down].filter(Boolean).join("/");
		const confirm = [zh ? "单击" : "Click", keys.confirm].filter(Boolean).join("/");
		const hints = [
			select && `${select} ${zh ? "选择" : "select"}`,
			`${confirm} ${zh ? "确认" : "activate"}`,
			activeCount !== undefined && keys.preview && `${keys.preview} ${t("christina.roster.title", { count: activeCount })}`,
			keys.cancel && `${keys.cancel} ${zh ? "关闭" : "close"}`,
		].filter(Boolean);
		// Drop whole hints from the left before clipping the close shortcut.
		while (hints.length > 1 && visibleWidth(hints.join(" · ")) + 2 > room) hints.shift();
		return ` ${hints.join(" · ")} `;
	}

	private renderRoster(
		roster: readonly ChristinaRosterRow[],
		width: number,
		height: number,
		framed: boolean,
	): { heading?: string; rows: string[] } {
		const { theme } = this.options;
		if (height < 1 || roster.length === 0) {
			this.rosterOffset = this.rosterMaxOffset = 0;
			const empty = this.settingsOffset === undefined ? "christina.roster.empty" : "christina.roster.hoverEmpty";
			return { rows: height < 1 ? [] : [theme.fg("dim", t(empty))] };
		}

		const now = Date.now();
		const body = roster.flatMap((row) => wrapTextWithAnsi(formatChristinaRosterRow(row, theme, now), width));
		const showHeading = framed || height >= 3 || (height === 2 && body.length > height);
		this.rosterPage = height - Number(showHeading && !framed);
		this.rosterMaxOffset = Math.max(0, body.length - this.rosterPage);
		this.scrollRoster(0);
		const visible = body.slice(this.rosterOffset, this.rosterOffset + this.rosterPage);
		if (!showHeading) return { rows: visible };

		const title = t("christina.roster.title", { count: roster.length });
		if (!this.rosterMaxOffset) return { heading: title, rows: visible };
		const position = `${this.rosterOffset + 1}–${this.rosterOffset + visible.length}/${body.length}`;
		const keys = this.keyLabels();
		const zh = getLocale() === "zh-CN";
		const scroll = [zh ? "滚轮" : "Wheel", keys.pageUp, keys.pageDown].filter(Boolean).join("/");
		const heading = `${title} · ${position} · ${scroll} ${zh ? "滚动员工列表" : "scroll workers"}`;
		const compact = `↕ ${position} ${title}`;
		return { heading: visibleWidth(heading) <= width ? heading : compact, rows: visible };
	}

	private keyLabels(): Record<PanelAction | "preview" | "back", string> {
		const configured = (action: PanelKey): readonly KeyId[] => {
			try {
				return this.options.getKeys?.(action) ?? getKeybindings().getKeys(action);
			} catch {
				return [DEFAULT_KEYS[action]];
			}
		};
		const host = this.options.getInputHost?.();
		const hostKeys: KeyId[] = [];
		if (host?.mode === "fullscreen") {
			// Fullscreen checks search before deferring viewport input to a focused
			// overlay. Search navigation and transcript paging are not global here.
			hostKeys.push(...getKeybindings().getKeys("tui.altScreen.search"));
		}
		if (host?.onDebug) hostKeys.push(Key.ctrlShift("d"));
		const blocked = new Set(hostKeys.map(panelKeyIdentity).filter(key => key !== undefined).map(key => key.id));
		const fallbackClose = CLOSE_KEYS.map(panelKeyIdentity).filter(key => key !== undefined);
		const claimed = new Set([...blocked, ...fallbackClose.map(key => key.id)]);
		const labels: Record<PanelAction, string> = { cancel: "", up: "", down: "", confirm: "", pageUp: "", pageDown: "" };
		for (const action of PANEL_ACTIONS) {
			const visible: string[] = [];
			for (const key of configured(`tui.select.${action}`)) {
				const effective = panelKeyIdentity(key);
				if (!effective || claimed.has(effective.id)) continue;
				claimed.add(effective.id);
				visible.push(effective.label);
			}
			labels[action] = visible.join("/");
		}
		labels.cancel ||= fallbackClose.find(key => !blocked.has(key.id))?.label ?? "";
		return {
			...labels,
			preview: claimed.has("right") ? "" : "→",
			back: claimed.has("left") ? "" : "←",
		};
	}

	private scrollRoster(delta: number): boolean {
		const next = Math.min(this.rosterMaxOffset, Math.max(0, this.rosterOffset + Math.trunc(delta)));
		if (this.rosterOffset === next) return false;
		this.rosterOffset = next;
		return true;
	}

	private activate(): void {
		if (this.selectedIndex === 0) {
			// Once enabled in a session, christina mode is intentionally locked on
			// and cannot be turned off.
			if (this.options.isBusy() || this.options.getSessionEnabled()) return;
			this.options.onToggleSession(true);
		} else {
			this.options.onToggleDefault(!this.options.getDefaultEnabled());
		}
	}

	private close(): void {
		this.closed = true;
		this.options.close();
	}
}
