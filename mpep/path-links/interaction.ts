// Hover preview and click-to-open for path-link chips.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getOsc8LinkAtColumn,
	type OverlayHandle,
	replaceControlCharacters,
	truncateToWidth,
	TuiAltScreen,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { readFullscreenLines } from "../shared/fullscreen-lines.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { openLocalPath } from "../shared/open-local-path.ts";
import { panelFrame as box } from "../shared/panel-frame.ts";
import { decodePathHref, isWebHref, PATH_HREF_PREFIX, resolvePrivatePathTarget } from "./paths.ts";

type PathTheme = Pick<Theme, "fg">;
type ViewportInputResult = { consume?: boolean } | undefined;

interface TuiInternals {
	handleViewportInput?: (data: string) => ViewportInputResult;
	openUrl?: (url: string) => void;
	isOverlayFocused?: () => boolean;
	renderFrame?: () => void;
	stopped?: boolean;
	currentLayout?: { width: number; height: number; primaryScrollView?: object };
	selectionAnchor?: { scrollView?: object };
	pressedUrl?: string;
}

interface Hover {
	href: string;
	x: number;
	y: number;
}

const HOVER_DELAY_MS = 160;

class PathPreview implements Component {
	private readonly path: string;
	private readonly theme: () => PathTheme;

	constructor(path: string, theme: () => PathTheme) {
		// File URLs can decode to control bytes. The preview is plain text;
		// sanitizing it must not change the URL passed to Pi's opener.
		this.path = replaceControlCharacters(path);
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < 8) return [];
		const theme = this.theme();
		const inner = width - 4;
		const body = wrapTextWithAnsi(this.path, Math.max(1, inner));
		const visible = body.slice(0, 8);
		if (body.length > 8) visible[7] = truncateToWidth(`${visible[7]}...`, inner, "...");
		const rule = box.line(width - 2);
		return [
			theme.fg(box.color, box.top(rule)),
			...visible.map((line) => {
				const text = truncateToWidth(line, inner, "");
				return (
					theme.fg(box.color, box.side + " ") +
					theme.fg("text", text + " ".repeat(Math.max(0, inner - visibleWidth(text)))) +
					theme.fg(box.color, " " + box.side)
				);
			}),
			theme.fg(box.color, box.bottom(rule)),
		];
	}
}

export function installPathLinkInteraction(options: {
	theme(): PathTheme;
	cwd?(): string;
	openPath?: typeof openLocalPath;
}): { attach(tui: TUI): boolean; dispose(): void } {
	const attachments = new Map<TuiAltScreen, () => void>();
	let disposed = false;

	const attach = (reference: TUI): boolean => {
		const tui = reference.valueOf();
		if (disposed || !(tui instanceof TuiAltScreen)) return false;
		if (attachments.has(tui)) return true;

		const internals = tui as unknown as TuiInternals;
		if (typeof internals.handleViewportInput !== "function" || typeof internals.openUrl !== "function") return false;

		let preview: OverlayHandle | undefined;
		let previewTimer: ReturnType<typeof setTimeout> | undefined;
		let hover: Hover | undefined;
		let paintedTop = tui.viewportTop;
		let staleRelease: string | undefined;

		// Only the OSC 8 target under this exact cell identifies a link. Never
		// clamp an invalid mouse report onto an unrelated row after a resize.
		const hrefAt = (x: number, y: number) => {
			const frame = internals.currentLayout;
			if (internals.stopped || !frame || x < 0 || x >= frame.width || y < 0 || y >= frame.height) return;
			if (x >= tui.terminal.columns || y >= tui.terminal.rows) return;
			const line = readFullscreenLines(tui, "borrow")?.[y];
			return line ? getOsc8LinkAtColumn(line, x) : undefined;
		};

		const stillHovered = (hit: Hover) => !internals.isOverlayFocused?.() &&
			tui.viewportTop === paintedTop && hrefAt(hit.x, hit.y) === hit.href;

		const hidePreview = () => {
			if (previewTimer) clearTimeout(previewTimer);
			previewTimer = undefined;
			hover = undefined;
			preview?.hide();
			preview = undefined;
		};

		const showPreview = (path: string, x: number, y: number) => {
			const width = Math.min(72, Math.max(16, Math.min(tui.terminal.columns - 2, visibleWidth(path) + 4)));
			if (width < 12) return;
			const component = new PathPreview(path, options.theme);
			const height = component.render(width).length;
			const col = Math.max(0, Math.min(x - Math.floor(width / 2), tui.terminal.columns - width));
			const row = y - height >= 0 ? y - height : Math.min(y + 1, Math.max(0, tui.terminal.rows - height));
			preview = tui.showOverlay(component, {
				width,
				maxHeight: height,
				col,
				row,
				nonCapturing: true,
			});
		};

		// Observe the committed screen on this instance, without pinning Pi's
		// doRender implementation or asking for a frame on a stable hover.
		const unwrapFrame = typeof internals.renderFrame === "function"
			? wrapMethod<TuiAltScreen, [], void>(tui, "renderFrame", next => {
				next();
				paintedTop = tui.viewportTop;
				if (hover && !stillHovered(hover)) hidePreview();
			})
			: undefined;

		const updateHover = (x: number, y: number) => {
			const href = hrefAt(x, y);
			if (hover && hover.href === href) {
				// Motion inside a link does not restart its dwell timer.
				hover.x = x;
				hover.y = y;
				return;
			}
			hidePreview();
			const target = decodePathHref(href) ?? (isWebHref(href) ? href : undefined);
			if (!href || !target) return;
			const hit = { href, x, y };
			hover = hit;
			previewTimer = setTimeout(() => {
				if (hover !== hit) return;
				previewTimer = undefined;
				if (!stillHovered(hit)) return hidePreview();
				showPreview(target, hit.x, hit.y);
			}, HOVER_DELAY_MS);
			previewTimer.unref();
		};

		const unwrapInput = wrapMethod<TuiAltScreen, [data: string], ViewportInputResult>(tui, "handleViewportInput", (next, data) => {
			const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
			if (!mouse || !unwrapFrame) {
				hidePreview();
				return next(data);
			}
			const button = Number(mouse[1]);
			const x = Number(mouse[2]) - 1;
			const y = Number(mouse[3]) - 1;
			const release = mouse[4] === "m";
			const hovering = !release && (button & 32) !== 0 && (button & 3) === 3 && !(button & 64);
			if (hovering && !internals.isOverlayFocused?.()) updateHover(x, y);
			else hidePreview();

			const href = internals.pressedUrl;
			if (!release || !href || !(isWebHref(href) || href.startsWith(PATH_HREF_PREFIX))) return next(data);
			// A wheel can update the primary scroll position before repaint.
			// Only invalidate that viewport, never a fixed component beside it.
			const view = internals.selectionAnchor?.scrollView;
			const scrolled = view && view === internals.currentLayout?.primaryScrollView && tui.viewportTop !== paintedTop;
			if (!scrolled && hrefAt(x, y) === href) return next(data);

			// Pi alone decides whether to click, select or copy. Veto only an
			// obsolete opener call during this synchronous mouse-up dispatch.
			staleRelease = href;
			try {
				return next(data);
			} finally {
				staleRelease = undefined;
			}
		});

		const unwrapOpen = wrapMethod<TuiAltScreen, [url: string], void>(tui, "openUrl", (next, url) => {
			if (url === staleRelease) return;
			// Pi owns click/drag arbitration and opens standard URLs (including file:).
			if (!url.startsWith(PATH_HREF_PREFIX)) return next(url);
			const source = decodePathHref(url);
			const target = source && resolvePrivatePathTarget(source, options.cwd?.());
			if (target) void (options.openPath ?? openLocalPath)(target).catch(() => {});
		});

		attachments.set(tui, () => {
			hidePreview();
			unwrapFrame?.();
			unwrapInput();
			unwrapOpen();
		});
		return true;
	};

	const unwrapLayout = wrapMethod<TuiAltScreen, [component: Component | undefined], void>(
		TuiAltScreen.prototype,
		"setLayoutRoot",
		function (next, component) {
			// Pi clears the root when unmounting a fullscreen renderer on a mode switch.
			if (!component) {
				attachments.get(this)?.();
				attachments.delete(this);
			}
			next(component);
			if (component) attach(this);
		},
	);

	return {
		attach,
		dispose() {
			if (disposed) return;
			disposed = true;
			unwrapLayout();
			for (const restore of attachments.values()) restore();
			attachments.clear();
		},
	};
}
