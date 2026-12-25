import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import { resetMouseTiming } from "./mouse-interaction-handler.ts";
import { installNoticeRefresh, type NoticeHost } from "./notice-refresh.ts";

interface DisplayHost extends NoticeHost {
	activeSelectorToken?: object;
	session: { isStreaming: boolean };
	settingsManager: { getShowLinkUrls(): boolean; getNotices(): Record<string, boolean> };
	renderer?: { resetTextSelection?(): void };
	ui: { requestRender(): void };
}

function displaySettings(host: DisplayHost) {
	return {
		links: host.settingsManager.getShowLinkUrls(),
		notices: host.settingsManager.getNotices(),
	};
}

function refreshLinks(host: DisplayHost, show: boolean): void {
	for (const child of host.chatContainer.children) {
		// Pi gives each message its own settings theme. All of its Markdown
		// slices (including hidden ones) share this object, not a fresh copy.
		const theme = Reflect.get(child, "markdownTheme");
		if (typeof theme?.showLinkUrls !== "boolean" || theme.showLinkUrls === show) continue;
		theme.showLinkUrls = show;
		child.invalidate();
	}
}

/**
 * Pi 1.11 rebuilds from persisted messages for two settings. During a run that
 * list is not a transcript: the assistant is appended AFTER message_end, and
 * tool rows keep receiving results even after their assistant was persisted.
 * Refresh only the affected presentation, never detach or rebind live rows.
 */
export function installLiveSettings(): () => void {
	const prototype = InteractiveMode.prototype;
	// These methods are private to Pi. Do not break the other fold hooks on
	// hosts that lack this settings/rebuild path.
	if (typeof Reflect.get(prototype, "showSettingsSelector") !== "function" ||
		typeof Reflect.get(prototype, "rebuildChatFromMessages") !== "function") return () => {};
	const notices = installNoticeRefresh();
	if (!notices) return () => {};
	const selectors = new WeakMap<object, ReturnType<typeof displaySettings>>();
	const disposeSelector = wrapMethod<DisplayHost, [], void>(prototype, "showSettingsSelector", function (next) {
		next();
		if (this.activeSelectorToken) selectors.set(this.activeSelectorToken, displaySettings(this));
	});
	const disposeRebuild = wrapMethod<DisplayHost, [], void>(prototype, "rebuildChatFromMessages", function (next) {
		// /reload also uses this method. Require the same still-open settings
		// selector, not a keypress, a timer, or merely a nonempty pending map.
		const token = this.activeSelectorToken;
		const previous = token && selectors.get(token);
		if (!token || !previous) return next();
		const current = displaySettings(this);
		selectors.set(token, current);
		const linksChanged = previous.links !== current.links;
		const noticesChanged = Object.keys(current.notices).some(key => previous.notices[key] !== current.notices[key]);
		if (!this.session.isStreaming || (!linksChanged && !noticesChanged)) return next();

		this.renderer?.resetTextSelection?.();
		resetMouseTiming();
		if (linksChanged) refreshLinks(this, current.links);
		if (noticesChanged) notices.refresh(this, previous.notices, current.notices);
		this.ui.requestRender();
	});
	return () => {
		disposeRebuild();
		disposeSelector();
		notices.dispose();
	};
}
