import { type ExtensionAPI, type Theme, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, isViewportTUI, Text, type TUI } from "@earendil-works/pi-tui";
import { bindCall, bindResult } from "./reading/tools.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { createToolMouseRegion } from "./view/mouse-interaction-handler.ts";
import { sanitizeCommand, setLatestTheme, shortenPath } from "./view/summary-preview-renderer.ts";
import { rendererKey } from "./state/tool-instances.ts";
import { getTurnId, liveState, turnStates } from "./state/turn-manager.ts";

const builtInNames = new Set(["read", "bash", "powershell", "write", "edit", "find", "grep", "ls"]);

function stringArg(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function compactCall(toolName: string, args: unknown, theme: Theme): Component {
	const fields = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const name = toolName === "bash" ? "$" : toolName === "powershell" ? "PS>" : toolName;
	const title = theme.fg("toolTitle", theme.bold(name));
	if (toolName === "bash" || toolName === "powershell") {
		const command = theme.fg("accent", sanitizeCommand(stringArg(fields.command)));
		const timeout = typeof fields.timeout === "number" && fields.timeout > 0
			? theme.fg("muted", ` (timeout ${fields.timeout}s)`)
			: "";
		return new Text(`${title} ${command}${timeout}`, 0, 0);
	}

	const rawPath = stringArg(fields.file_path ?? fields.path);
	const path = shortenPath(rawPath || (["find", "grep", "ls"].includes(toolName) ? "." : ""));
	let detail = path ? theme.fg("accent", path) : theme.fg("toolOutput", "...");
	if (toolName === "read") {
		const offset = typeof fields.offset === "number" ? fields.offset : undefined;
		const limit = typeof fields.limit === "number" ? fields.limit : undefined;
		if (offset !== undefined || limit !== undefined) {
			const start = offset ?? 1;
			const end = limit === undefined ? "" : `-${start + limit - 1}`;
			detail += theme.fg("warning", `:${start}${end}`);
		}
	} else if (toolName === "write" && typeof fields.content === "string" && fields.content) {
		detail += theme.fg("muted", ` (${fields.content.split("\n").length} lines)`);
	} else if (toolName === "find" || toolName === "grep") {
		const pattern = stringArg(fields.pattern);
		detail = `${theme.fg("accent", toolName === "grep" ? `/${pattern}/` : pattern)} in ${detail}`;
	}
	return new Text(`${title} ${detail}`, 0, 0);
}

// Pi 1.11 does not include the TUI in the public render context. Inspect the
// component's live UI reference on each render, not a setting or a cached mode:
// Pi can remount the same tool on a different renderer without replaying it.
const regularScreen = Symbol("turn-fold.regular-screen");

function bindRendererMode(pi: ExtensionAPI): void {
	const proto = ToolExecutionComponent.prototype;
	if (typeof pi.on !== "function" || typeof Reflect.get(proto, "getRenderContext") !== "function") return;
	const release = wrapMethod<{ ui?: TUI; toolName: string }, [Component | undefined], object>(
		proto, "getRenderContext", function (next, last) {
			const context = next(last);
			if (builtInNames.has(this.toolName) && this.ui?.mode === "regular" && !isViewportTUI(this.ui)) {
				// Tag only this invocation. Neither the native renderer's state nor
				// the context spread passed downstream carries the private marker.
				Object.defineProperty(context, regularScreen, { value: true });
			}
			return context;
		},
	);
	pi.on("session_shutdown", release);
}

function disclosure(context: { state: object }) {
	const key = rendererKey(context.state);
	if (key === undefined) return;
	const turnId = getTurnId(key);
	if (turnId === undefined) return;
	// Only the regular screen lacks the individual tool click path. Keep the
	// existing per-tool choice independent of Ctrl+O on viewport renderers.
	const expanded = regularScreen in context
		? liveState.globalExpanded
		: turnStates.get(turnId)?.tools.get(key)?.isExpanded;
	return { key, turnId, expanded };
}

export function registerBuiltInToolRenderers(pi: ExtensionAPI): void {
	bindRendererMode(pi);
	pi.registerToolRenderer((toolName, next) => {
		const downstream = next();
		if (!builtInNames.has(toolName) || !downstream) return downstream;

		// Pi's context.state is shared by renderCall/renderResult for one tool execution.
		// Keep that state intact (edit stores its live preview box there) but cache each
		// native component independently of Pi's lastComponent, which is our outer view.
		const nativeCalls = new WeakMap<object, Component>();
		const nativeResults = new WeakMap<object, Component>();
		const { renderCall, renderResult } = downstream;
		return {
			...downstream,
			renderCall: renderCall && ((args, theme, context) => {
				setLatestTheme(theme);
				const tool = disclosure(context);
				const expanded = tool?.expanded ?? context.expanded;
				const lastComponent = nativeCalls.get(context.state);
				nativeCalls.delete(context.state);
				const native = renderCall(args, theme, { ...context, expanded, lastComponent });
				nativeCalls.set(context.state, native);
				if (!tool) return native;
				const compact = () => compactCall(toolName, args, theme);
				const displayed = createToolMouseRegion(expanded ? native : compact(), tool.key, tool.turnId);
				bindCall(toolName, renderCall, [args, theme, context], displayed, native, compact);
				return displayed;
			}),
			renderResult: renderResult && ((result, options, theme, context) => {
				setLatestTheme(theme);
				const tool = disclosure(context);
				const expanded = tool?.expanded ?? options.expanded;
				const lastComponent = nativeResults.get(context.state);
				nativeResults.delete(context.state);
				// Run native updates even when hidden: edit can update the call diff from
				// result.details, and shell renderers must settle their progress timers.
				const native = renderResult(result, { ...options, expanded }, theme, { ...context, expanded, lastComponent });
				nativeResults.set(context.state, native);
				if (!tool) return native;
				const displayed = expanded ? createToolMouseRegion(native, tool.key, tool.turnId) : new Text("", 0, 0);
				bindResult(renderResult, [result, options, theme, context], displayed, native);
				return displayed;
			}),
		} satisfies ToolRenderers;
	});
}
