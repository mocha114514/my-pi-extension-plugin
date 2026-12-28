/** On-demand, centered Git file browser. No preview I/O runs in the footer's polling loop. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	GIT_CHANGE_CATEGORIES,
	type GitChangeCategory,
	type GitChangeFile,
	readGitChanges,
} from "../../shared/git/changes.ts";
import { getLocale, t, type MessageKey } from "../../shared/i18n/index.ts";
import { type GitFileSource, readGitFileDiff } from "../../shared/git/file-diff.ts";
import { type GitCommit, type GitHistoryPage, readCommitChanges, readGitHistory } from "../../shared/git/history.ts";
import { centeredPopup, getMainEditor } from "../../shared/editor/border.ts";
import { claimPopup, popupPress } from "../../shared/exclusive-popup.ts";
import { showShortcutHints } from "../../shared/interaction/hints.ts";
import { readPanelNavigation } from "../../shared/interaction/navigation.ts";
import { hitsPopupClose, panelFrame as box, popupBorder, popupCloseStart } from "../../shared/panel-frame.ts";
import { showGitCodePreview } from "./code-preview.ts";
import { captureDraft } from "./draft.ts";
import { HistorySearch } from "./history-search.ts";
import { BrowserCursor, sameItem, type PreviewRow, type PreviewSection } from "./navigation.ts";
import { commitLabel, previewHint, wrapPath } from "./preview-format.ts";

type PreviewTheme = Pick<Theme, "fg"> & Partial<Pick<Theme, "bg">>;

const CATEGORY_LABELS = {
	modified: "gitPreview.modified",
	added: "gitPreview.added",
	deleted: "gitPreview.deleted",
	renamed: "gitPreview.renamed",
	copied: "gitPreview.copied",
	typeChanged: "gitPreview.typeChanged",
	untracked: "gitPreview.untracked",
	conflicted: "gitPreview.conflicted",
} as const satisfies Record<GitChangeCategory, MessageKey>;

const HISTORY_PAGE_SIZE = 10;

interface History {
	/** Oldest first on screen; Git's pagination remains newest first. */
	commits: PreviewSection[];
	anchor?: string;
	hasMore: boolean;
	failed: boolean;
	pending?: AbortController;
}

interface ReviewGroup {
	files: readonly GitChangeFile[];
	reveal: (current: GitChangeFile) => void;
}

function categoryFiles(files: GitChangeFile[], category: GitChangeCategory): GitChangeFile[] {
	return files.filter(file => file.categories.includes(category));
}

export interface GitPreviewPanelOptions {
	theme: () => PreviewTheme;
	maxHeight: () => number;
	requestRender: () => void;
	onClose: () => void;
	onRefresh?: () => void;
	showHints?: () => boolean;
	isActive?: () => boolean;
	press?: () => () => boolean;
	onOpen: (file: GitChangeFile, source: GitFileSource, review: ReviewGroup) => Promise<void>;
	loadHistory: (options: {
		anchor?: string;
		skip: number;
		limit: number;
		signal: AbortSignal;
	}) => Promise<GitHistoryPage>;
	loadCommit: (commit: GitCommit) => Promise<GitChangeFile[]>;
}

/** Rendering and hit-testing share the same wrapped rows, including after scrolling. */
export class GitPreviewPanel implements Component {
	private readonly options: GitPreviewPanelOptions;
	private readonly cursor = new BrowserCursor();
	private validPress?: () => boolean;
	private rootState: "loading" | "failed" | "ready" = "ready";
	private readonly workspace: PreviewSection = {
		id: "workspace",
		source: { kind: "workspace" },
		expanded: true,
		categories: new Set(),
	};
	focused = false;
	private history: History = { commits: [], hasMore: true, failed: false };
	private search?: { view: HistorySearch<PreviewSection>; pages?: History };
	private disposed = false;
	private initialPosition = true;
	private scrollAnchor: { key: string; offset: number } | undefined;
	private reviewTarget?: { section: PreviewSection; category: GitChangeCategory; file: GitChangeFile };
	private notice: string | undefined;
	private scrollOffset = 0;
	private width = 0;
	private viewport = 0;
	private trailingPadding = 0;
	private bodyCache:
		| { width: number; theme: PreviewTheme; locale: string; rows: PreviewRow[] }
		| undefined;

	constructor(options: GitPreviewPanelOptions) {
		this.options = options;
	}

	get acceptsShortcut(): boolean {
		return !this.disposed && !this.search;
	}

	start(): void {
		this.rootState = "ready";
		void this.loadMore(true);
	}

	/** A manual refresh starts a new snapshot, not a page of the old HEAD. */
	reset(): void {
		this.history.pending?.abort();
		this.history = { commits: [], hasMore: true, failed: false };
		this.rootState = "loading";
		this.workspace.files = undefined;
		this.workspace.failed = false;
		this.workspace.expanded = true;
		this.cursor.key = "workspace:header:0";
		this.reviewTarget = undefined;
		this.scrollAnchor = undefined;
		this.initialPosition = true;
		this.notice = undefined;
		this.validPress = undefined;
		this.invalidate();
		this.options.requestRender();
	}

	dispose(): void {
		this.disposed = true;
		this.history.pending?.abort();
		this.search?.pages?.pending?.abort();
	}

	setFiles(files: GitChangeFile[]): void {
		this.workspace.files = files;
		this.workspace.failed = false;
		this.invalidate();
	}

	setFailed(): void {
		if (this.rootState === "loading") {
			this.rootState = "failed";
			this.history.failed = true;
		}
		this.workspace.failed = true;
		this.invalidate();
	}

	invalidate(): void {
		this.bodyCache = undefined;
	}

	render(width: number): string[] {
		this.width = Math.max(0, Math.floor(width));
		if (this.width === 0) return [];
		if (this.width < 4) {
			this.viewport = 0;
			return [truncateToWidth(this.search ? "/" : t("gitPreview.title"), this.width, "")];
		}
		// A fixed viewport prevents the centered modal from moving as pages arrive.
		const height = Math.max(1, Math.floor(this.options.maxHeight()));
		if (this.search) {
			const { view, pages = this.history } = this.search;
			const top = this.top();
			if (height === 1) return [top];
			const lines = view.rows(this.width - 4, height - 2, this.options.theme(), pages, HISTORY_PAGE_SIZE);
			return [top, ...lines.map(line => this.frameRow(line)), this.bottom()];
		}
		const rows = this.body();
		const previousViewport = this.viewport;
		this.viewport = Math.max(0, height - 2);
		if (this.viewport !== previousViewport) {
			this.scrollOffset = Math.min(this.scrollOffset, Math.max(0, rows.length - 1));
			this.trailingPadding = Math.max(0, this.scrollOffset + this.viewport - rows.length);
		}
		this.applyScrollAnchor(rows);
		if (this.initialPosition) {
			const workspace = rows.findIndex(row => row.key === "workspace:header:0");
			this.scrollOffset = Math.max(0, Math.min(workspace, rows.length - this.viewport));
			this.trailingPadding = 0;
			if (!this.history.pending && (this.workspace.files || this.workspace.failed)) this.initialPosition = false;
		}
		this.clampScroll(rows.length);
		this.revealReviewedFile(rows);
		const top = this.top();
		if (height === 1) return [top];
		const index = this.cursor.locate(rows);
		if (this.viewport > 0) {
			if (index < this.scrollOffset) this.scrollOffset = index;
			else if (index >= this.scrollOffset + this.viewport) this.scrollOffset = index - this.viewport + 1;
		}
		const visible = rows.slice(this.scrollOffset, this.scrollOffset + this.viewport)
			.map(row => this.frameRow(row.text, sameItem(row, rows[index])));
		while (visible.length < this.viewport) visible.push(this.frameRow(""));
		return [top, ...visible, this.bottom(rows.length)];
	}

	handleInput(data: string): void {
		if (this.disposed || this.options.isActive?.() === false || isKeyRelease(data)) return;
		if (this.search) {
			// The picker owns printable keys (including r and /), paste and caret motion.
			if (matchesKey(data, "escape")) this.finishSearch(false);
			else if (matchesKey(data, "enter") || data === "\n") this.finishSearch(true);
			else if (matchesKey(data, "pageUp")) void this.loadMore();
			else if (this.search.view.edit(data)) this.cancelSearchPage();
			this.options.requestRender();
			return;
		}
		if (data.includes("\x1b[200~")) return;
		const key = readPanelNavigation(data);
		if (key === "cancel") return this.options.onClose();
		if (!key && !isKeyRepeat(data) && matchesKey(data, "r")) return this.options.onRefresh?.();
		if (!key && !isKeyRepeat(data) && matchesKey(data, "/")) {
			this.rememberPosition();
			this.search = { view: new HistorySearch(this.history.commits) };
			this.options.requestRender();
			return;
		}
		if (!key) return;
		const rows = this.body();
		this.applyScrollAnchor(rows);
		this.revealReviewedFile(rows);
		this.initialPosition = false;
		const row = rows[this.cursor.locate(rows)];
		if (key === "confirm") {
			this.activate(row);
		} else if (key === "left" || key === "right") {
			if (!row.section) return;
			const expanded = row.category ? row.section.categories.has(row.category) : row.section.expanded;
			if (key === "left" && (row.file || !expanded)) this.cursor.parent(row);
			else if (!row.file && expanded !== (key === "right")) this.activate(row);
		} else {
			this.cursor.move(key, rows, this.viewport);
			if (key === "pageUp" || key === "pageDown") {
				this.scrollOffset += (key === "pageUp" ? -1 : 1) * Math.max(1, this.viewport - 1);
				this.clampScroll(rows.length);
			}
			this.scrollOffset = this.cursor.follow(rows, this.scrollOffset, this.viewport);
			// Home retains the original scroll-to-top history gesture. Arrow
			// navigation can instead select the pager and activate it with Enter.
			if (key === "home" || (key === "pageUp" && !this.scrollOffset)) void this.loadMore();
		}
		this.options.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed || this.options.isActive?.() === false) return { handled: true };
		if (event.type === "press") this.validPress = this.options.press?.();
		if (event.type === "click" && this.options.press) {
			const valid = this.validPress;
			this.validPress = undefined;
			if (!valid?.()) return { handled: true };
		}
		const closeButton = hitsPopupClose(this.width, event);
		if (this.search && (!closeButton || event.type === "wheel")) {
			if (this.search.view.mouse(event)) void this.loadMore();
			return { handled: true, render: event.type !== "move" };
		}
		if (event.type === "wheel") {
			this.scroll(Math.trunc(event.wheelDelta ?? 0));
			return { handled: true, render: true };
		}
		if (event.button !== "left") return undefined;
		// Claim presses so clicks belong to the overlay, not the transcript.
		if (event.type === "press") return { handled: true };
		if (event.type !== "click") return undefined;
		if (event.shift || event.alt || event.ctrl) return { handled: true };
		const clicks = event.clickCount ?? 1;
		if (closeButton) {
			if (clicks === 1) this.options.onClose();
			return { handled: true };
		}
		const inBody = event.y > 0 && event.y <= this.viewport && event.x > 0 && event.x < this.width - 1;
		if (!inBody) return { handled: true };
		const row = this.body()[this.scrollOffset + event.y - 1];
		if (!row || !(row.history || row.section)) return { handled: true };
		const contentX = event.x - 2;
		if (row.file && (contentX < row.pathStart! || contentX >= row.pathEnd!)) return { handled: true };
		this.cursor.key = row.key;
		if (clicks === (row.section && !row.category ? 2 : 1)) this.activate(row);
		return { handled: true, render: true };
	}

	private activate(row: PreviewRow): void {
		const { section, category, file } = row;
		if (row.history) {
			void this.loadMore();
		} else if (section && !category) {
			this.toggle(section);
		} else if (section && category && file) {
			void this.open(section, category, file);
		} else if (section && category) {
			if (section.categories.has(category)) section.categories.delete(category);
			else section.categories.add(category);
			this.notice = undefined;
			this.invalidate();
		}
	}

	private applyScrollAnchor(rows: PreviewRow[]): void {
		const anchor = this.scrollAnchor;
		if (!anchor) return;
		const position = rows.findIndex(row => row.key === anchor.key);
		if (position >= 0) {
			this.scrollOffset = Math.max(0, position - anchor.offset);
			this.trailingPadding = Math.max(0, this.scrollOffset + this.viewport - rows.length);
		}
		this.scrollAnchor = undefined;
	}

	private scroll(delta: number): void {
		this.applyScrollAnchor(this.body());
		this.initialPosition = false;
		this.scrollAnchor = undefined;
		this.scrollOffset += delta;
		this.clampScroll(this.body().length);
		this.cursor.align(this.body(), this.scrollOffset, this.viewport);
		if (delta < 0 && this.scrollOffset === 0) void this.loadMore();
	}

	private cancelSearchPage(): void {
		const pages = this.search?.pages;
		if (!pages?.pending) return;
		pages.pending.abort();
		pages.pending = undefined;
	}

	private finishSearch(accept: boolean): void {
		const search = this.search;
		if (!search) return;
		const target = search.view.selected;
		if (accept && !target) return;
		this.cancelSearchPage();
		this.search = undefined;
		if (!accept || !target) return;

		// Only Enter publishes the extra pages. Keep all existing section objects,
		// including their expanded categories and any file reads still in flight.
		this.history = search.pages ?? this.history;
		this.reviewTarget = undefined;
		this.initialPosition = false;
		this.notice = undefined;
		this.cursor.key = `${target.id}:header:0`;
		this.scrollAnchor = { key: this.cursor.key, offset: 0 };
		this.invalidate();
		if (!target.expanded) this.toggle(target);
	}

	private async loadMore(initial = false): Promise<void> {
		let history = this.search?.pages ?? this.history;
		if (this.disposed || this.rootState === "loading" || history.pending || !history.hasMore) return;
		if (this.rootState === "failed") {
			if (!this.search) this.options.onRefresh?.();
			return;
		}
		// Fork lazily, never while the initial list page is still arriving.
		// Esc can discard a search without reconstructing scroll or expansion state.
		if (!initial && this.search && !this.search.pages) {
			history = { ...history, commits: history.commits.slice() };
			this.search.pages = history;
		}
		const request = new AbortController();
		history.pending = request;
		history.failed = false;
		if (history === this.history) this.invalidate();
		this.options.requestRender();
		try {
			const page = await this.options.loadHistory({
				anchor: history.anchor,
				skip: history.commits.length,
				limit: HISTORY_PAGE_SIZE,
				signal: request.signal,
			});
			if (request.signal.aborted) return;
			// Capture at completion: the user may have scrolled during the read.
			if (history === this.history) this.rememberPosition();
			history.anchor ??= page.anchor;
			history.hasMore = page.hasMore;
			history.commits.unshift(...page.commits.toReversed().map((commit): PreviewSection => ({
				id: commit.hash,
				source: { kind: "commit", commit },
				expanded: false,
				categories: new Set(),
			})));
			this.search?.view.refresh(history.commits);
		} catch {
			if (!request.signal.aborted) history.failed = true;
		} finally {
			if (!request.signal.aborted) {
				history.pending = undefined;
				if (history === this.history) this.invalidate();
				this.options.requestRender();
			}
		}
	}

	private rememberPosition(): void {
		if (this.initialPosition || this.scrollAnchor) return;
		const rows = this.body();
		let index = this.scrollOffset;
		// The history status stays at the absolute top. Anchor the first
		// real row below it so newly inserted commits do not replace the view.
		while (rows[index]?.history) index++;
		const row = rows[index];
		if (row) this.scrollAnchor = { key: row.key, offset: index - this.scrollOffset };
	}

	private toggle(section: PreviewSection): void {
		this.initialPosition = false;
		section.expanded = !section.expanded;
		this.notice = undefined;
		this.invalidate();
		if (section.expanded && section.source.kind === "commit" && !section.files && !section.loading) {
			void this.loadSection(section);
		}
	}

	private async loadSection(section: PreviewSection): Promise<void> {
		if (section.source.kind !== "commit") return;
		section.loading = true;
		section.failed = false;
		this.invalidate();
		this.options.requestRender();
		// A refresh can retire this section while the panel remains mounted.
		const current = () => !this.disposed && this.history.commits.includes(section);
		try {
			const files = await this.options.loadCommit(section.source.commit);
			if (!current()) return;
			this.rememberPosition();
			section.files = files;
		} catch {
			if (!current()) return;
			section.failed = true;
		} finally {
			if (current()) {
				section.loading = false;
				this.invalidate();
				this.options.requestRender();
			}
		}
	}

	private async open(section: PreviewSection, category: GitChangeCategory, file: GitChangeFile): Promise<void> {
		this.notice = undefined;
		this.initialPosition = false;
		// Traverse file metadata in display order, independent of wrapping and folding.
		// A worktree path can appear in multiple categories; keep the clicked one.
		const workspace = section.source.kind === "workspace";
		const categories = workspace ? [category] : GIT_CHANGE_CATEGORIES;
		const files = categories.flatMap(key => categoryFiles(section.files!, key));
		try {
			await this.options.onOpen(file, section.source, {
				files,
				reveal: current => {
					const target = workspace ? category : current.categories[0];
					if (!section.categories.has(target)) {
						section.categories.add(target);
						this.invalidate();
					}
					this.reviewTarget = { section, category: target, file: current };
					this.options.requestRender();
				},
			});
		} catch {
			if (!this.disposed) this.notice = t("gitPreview.openFailed");
		}
		if (!this.disposed) this.options.requestRender();
	}

	// Apply after history anchoring, using the actual viewport at return time.
	private revealReviewedFile(rows: PreviewRow[]): void {
		const target = this.reviewTarget;
		if (!target || !this.viewport) return;
		this.reviewTarget = undefined;
		const matches = (row: PreviewRow) =>
			row.section === target.section && row.category === target.category && row.file === target.file;
		const first = rows.findIndex(matches);
		if (first < 0) return;
		this.cursor.key = rows[first].key;
		this.scrollOffset = this.cursor.follow(rows, this.scrollOffset, this.viewport);
	}

	private clampScroll(total: number): void {
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total + this.trailingPadding - this.viewport)));
	}

	private body(): PreviewRow[] {
		const width = Math.max(1, this.width - 4);
		const theme = this.options.theme();
		const locale = getLocale();
		if (this.bodyCache?.width === width && this.bodyCache.theme === theme && this.bodyCache.locale === locale) {
			return this.bodyCache.rows;
		}
		const key = this.rootState === "loading" || this.history.pending
			? "gitPreview.historyLoading"
			: this.history.failed ? "gitPreview.historyFailed"
				: this.history.hasMore ? "gitPreview.historyMore" : "gitPreview.historyEnd";
		const rows = wrapTextWithAnsi(t(key), width).map((line, index): PreviewRow => ({
			key: `history:${index}`,
			text: theme.fg(this.history.failed ? "warning" : "muted", line),
			history: true,
		}));
		for (const section of [...this.history.commits, this.workspace]) this.sectionRows(section, width, rows);
		this.bodyCache = { width, theme, locale, rows };
		return rows;
	}

	private sectionRows(section: PreviewSection, width: number, rows: PreviewRow[]): void {
		const theme = this.options.theme();
		const label = section.source.kind === "workspace"
			? t("gitPreview.workspace")
			: commitLabel(section.source.commit);
		const count = section.files ? ` (${section.files.length})` : "";
		const header = `${section.expanded ? "▼" : "▶"} ${label}${count}`;
		wrapTextWithAnsi(header, width).forEach((line, index) => {
			rows.push({ key: `${section.id}:header:${index}`, text: theme.fg("accent", line), section });
		});
		if (!section.expanded) return;
		const message = section.failed
			? t("gitPreview.failed")
			: !section.files ? t("gitPreview.loading")
				: section.files.length === 0 ? t("gitPreview.empty") : undefined;
		if (message) {
			wrapTextWithAnsi(message, Math.max(1, width - 2)).forEach((line, index) => {
				rows.push({
					key: `${section.id}:message:${index}`,
					text: " ".repeat(Math.min(2, width - 1)) + theme.fg(section.failed ? "error" : "muted", line),
				});
			});
			return;
		}
		const files = section.files!;
		let addWidth = 2;
		let deleteWidth = 2;
		for (const file of files) {
			addWidth = Math.max(addWidth, String(file.additions ?? 0).length + 1);
			deleteWidth = Math.max(deleteWidth, String(file.deletions ?? 0).length + 1);
		}
		for (const category of GIT_CHANGE_CATEGORIES) {
			const entries = categoryFiles(files, category);
			if (entries.length === 0) continue;
			const expanded = section.categories.has(category);
			const categoryLabel = `${expanded ? "▼" : "▶"} ${t(CATEGORY_LABELS[category])} (${entries.length})`;
			const indent = Math.min(2, Math.max(0, width - 1));
			wrapTextWithAnsi(categoryLabel, Math.max(1, width - indent)).forEach((line, index) => {
				rows.push({
					key: `${section.id}:${category}:header:${index}`,
					text: " ".repeat(indent) + theme.fg(category === "conflicted" ? "error" : "accent", line),
					section,
					category,
				});
			});
			if (!expanded) continue;
			for (const file of entries) rows.push(...this.fileRows(section, category, file, width, addWidth, deleteWidth));
		}
	}

	private fileRows(
		section: PreviewSection,
		category: GitChangeCategory,
		file: GitChangeFile,
		width: number,
		addWidth: number,
		deleteWidth: number,
	): PreviewRow[] {
		const theme = this.options.theme();
		let stats: string;
		if (file.kind === "text" && file.additions !== null && file.deletions !== null) {
			stats = theme.fg("toolDiffAdded", `+${file.additions}`.padStart(addWidth)) + " " +
				theme.fg("toolDiffRemoved", `-${file.deletions}`.padStart(deleteWidth));
		} else {
			const key = file.kind === "binary"
				? "gitPreview.binary"
				: file.kind === "conflict" ? "gitPreview.conflict" : "gitPreview.unavailable";
			stats = theme.fg(file.kind === "conflict" ? "error" : "muted", t(key));
		}
		const statsWidth = visibleWidth(stats);
		const indent = Math.min(4, Math.max(0, width - 1));
		const inline = width - indent - statsWidth - 1 >= 12;
		const pathWidth = Math.max(1, width - indent - (inline ? statsWidth + 1 : 0));
		const prefix = `${section.id}:${category}:${file.path}`;
		const rows = wrapPath(file.path, pathWidth).map((path, index): PreviewRow => {
			const suffix = inline && index === 0
				? " ".repeat(Math.max(1, width - indent - visibleWidth(path) - statsWidth)) + stats
				: "";
			return {
				key: `${prefix}:path:${index}`,
				text: " ".repeat(indent) + theme.fg("mdLink", path) + suffix,
				section,
				category,
				file,
				pathStart: indent,
				pathEnd: indent + visibleWidth(path),
			};
		});
		if (!inline) {
			wrapTextWithAnsi(stats, width).forEach((line, index) => {
				rows.push({
					key: `${prefix}:stats:${index}`,
					text: " ".repeat(Math.max(0, width - visibleWidth(line))) + line,
				});
			});
		}
		return rows;
	}

	private frameRow(text: string, selected = false): string {
		const theme = this.options.theme();
		const inner = Math.max(0, this.width - 2);
		const padding = Math.min(1, Math.floor(inner / 2));
		const fitted = truncateToWidth(text, Math.max(0, inner - padding * 2), "");
		const content = " ".repeat(padding) + fitted + " ".repeat(Math.max(0, inner - padding - visibleWidth(fitted)));
		const side = theme.fg(box.color, box.side);
		if (!selected) return side + content + side;
		if (!theme.bg) return theme.fg("accent", "›") + content + side;
		return side + theme.bg("selectedBg", content) + side;
	}

	private top(): string {
		const title = this.search
			? this.search.view.title(popupCloseStart(this.width) - 1, this.focused)
			: ` ${t("gitPreview.title")} `;
		return popupBorder(this.options.theme(), this.width, "top", title);
	}

	private bottom(total?: number): string {
		const theme = this.options.theme();
		const position = total !== undefined && (total > this.viewport || this.scrollOffset > 0)
			? ` ${this.scrollOffset + 1}–${Math.min(total, this.scrollOffset + this.viewport)}/${total}`
			: "";
		if (this.search) return popupBorder(theme, this.width, "bottom", ` ${this.search.view.footer()} `);
		if (this.notice) return popupBorder(theme, this.width, "bottom", ` ${this.notice}${position} `, { color: "warning" });
		const hint = this.options.showHints?.()
			? previewHint(this.width, t("gitPreview.keyHint"), position, t("gitPreview.keyHintShort"))
			: previewHint(this.width, t("gitPreview.hint"), position);
		return popupBorder(theme, this.width, "bottom", hint);
	}
}

const defaultReaders = {
	workspace: readGitChanges,
	history: readGitHistory,
	commit: readCommitChanges,
	diff: readGitFileDiff,
};

export function showGitPreview(options: {
	tui: TUI;
	theme: () => Pick<Theme, "fg" | "bg" | "getBgAnsi">;
	/** A double click already has a verified root. F6 starts in the loading view. */
	root?: string;
	requestRoot?: (ready: (root: string | null) => void) => void;
	onMount?: (panel: GitPreviewPanel) => void;
	onClose: () => void;
	readers?: typeof defaultReaders;
}): () => void {
	const { tui, readers = defaultReaders } = options;
	let root = options.root;
	let controller = new AbortController();
	let closed = false;
	let handle: OverlayHandle | undefined;
	let closeFile: (() => void) | undefined;
	const close = () => {
		if (closed) return;
		closed = true;
		panel.dispose();
		controller.abort();
		closeFile?.();
		// Pi may have swapped editors while this visit was open. Never
		// redirect a selector or approval that now owns the focus.
		if (handle?.isFocused?.()) {
			const target = getMainEditor(tui);
			if (editor || target) handle.unfocus({ target: target ?? null });
		}
		handle?.hide();
		visit.release();
		options.onClose();
	};
	const layout = centeredPopup(tui, "90%", 80);
	const panel = new GitPreviewPanel({
		theme: options.theme,
		maxHeight: () => layout.maxHeight,
		requestRender: () => { if (!closed) tui.requestRender(); },
		onClose: close,
		onRefresh: refresh,
		showHints: () => showShortcutHints(tui),
		isActive: () => !closed && !!handle?.isFocused() && !closeFile,
		press: () => popupPress(tui),
		// The panel only starts reads after load() has published a verified root.
		loadHistory: page => readers.history(root!, page),
		loadCommit: commit => readers.commit(root!, commit, controller.signal),
		onOpen: async (file, source, review) => {
			if (closed || !root || closeFile) return;
			closeFile = showGitCodePreview({
				tui,
				parent: visit,
				theme: options.theme,
				root,
				file,
				source,
				group: review.files,
				readDiff: readers.diff,
				canReference: () => !!append && editor === getMainEditor(tui),
				onReference: reference => {
					if (!closed && editor === getMainEditor(tui) && append?.(reference)) close();
				},
				onClose: current => {
					closeFile = undefined;
					if (!closed) review.reveal(current);
				},
			});
		},
	});
	// A focused peer may own a draft of its own. Close it before capturing
	// the main editor, and keep nested file views in this same visit.
	const visit = claimPopup(tui, panel, close);
	const editor = getMainEditor(tui);
	const append = editor?.focused ? captureDraft(tui) : undefined;
	try {
		handle = tui.showOverlay(panel, layout);
		options.onMount?.(panel);
		if (root) load(root, controller.signal);
		else refresh();
	} catch (error) {
		close();
		throw error;
	}
	return close;

	function refresh(): void {
		controller.abort();
		controller = new AbortController();
		const { signal } = controller;
		panel.reset();
		root = undefined;
		if (options.requestRoot) options.requestRoot(next => load(next, signal));
		else load(options.root ?? null, signal);
	}

	function load(next: string | null, signal: AbortSignal): void {
		if (signal.aborted) return;
		if (!next) {
			panel.setFailed();
			tui.requestRender();
			return;
		}
		root = next;
		panel.start();
		void readers.workspace(next, signal).then(files => {
			if (signal.aborted) return;
			panel.setFiles(files);
			tui.requestRender();
		}).catch(() => {
			if (signal.aborted) return;
			panel.setFailed();
			tui.requestRender();
		});
	}
}
