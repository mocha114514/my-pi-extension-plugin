import {
	assistants, cards, forgetPaint, nativeTools, recordGroup, sources, type AssistantBinding,
} from "../reading/bindings.ts";
import { t } from "../../shared/i18n/index.ts";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	InteractiveMode,
	type MarkdownTransformer,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	isViewportTUI,
	Markdown,
	type MarkdownTheme,
	Spacer,
	Text,
	TuiMainScreen,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { createProcessFoldBody, createProcessFoldHeader, createProcessFoldSeparator } from "./process-fold-components.ts";
import type { Activity, MessageState, ThinkingRecord, TurnState } from "../extension-types.ts";
import { bindRenderer } from "../state/tool-instances.ts";
import { exposeRows, identifyRows } from "../selection/painted-range.ts";
import { disclosureHit } from "../selection/gestures.ts";
import { markFoldChange } from "../state/fold-change.ts";
import { transformMarkdown } from "./markdown-transform.ts";
import {
	createRenderedMouseRegion,
	createSummaryMouseRegion,
	handleBlankTurnClick,
} from "./mouse-interaction-handler.ts";
import {
	previewWindow,
	getActivePreview,
	getLatestTheme,
	renderSummaryLines,
	safeThemeFg,
	toolHeader,
} from "./summary-preview-renderer.ts";
import {
	customClaims,
	getMessageState,
	liveState,
	setAllGlobalExpanded,
	toolCallTurnMap,
	toolViews,
	turnStates,
} from "../state/turn-manager.ts";

class FixedLines implements Component {
	private lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		return this.lines.map((line) => truncateToWidth(line, Math.max(1, width), "..."));
	}
	invalidate(): void {}
}

// A group can span multiple assistant messages. Transform each thinking block with
// the metadata and current streaming flag of its source, not the group's first host.
const thinkingOwners = new WeakMap<ThinkingRecord, { owner: AssistantInternals; index: number }>();
let paintingMainScreen: TuiMainScreen | undefined;

/** Reading requires a mounted source with an explicitly displayable block.
 * A stale group, hidden source or redacted replacement cannot authorize it. */
export function readableThought(activity: ThinkingRecord): AssistantInternals | undefined {
	const source = thinkingOwners.get(activity);
	if (!source || source.owner.hideThinkingBlock !== false) return;
	const binding = assistants.get(source.owner);
	if (!binding?.current() || binding.state.blocks.get(source.index) !== activity) return;
	const block = source.owner.lastMessage?.content[source.index];
	if (block?.type !== "thinking" || (block.redacted !== undefined && block.redacted !== false)) return;
	if (block.thinking === activity.output) return source.owner;
}

export function toggleThought(group: TurnState, activity: ThinkingRecord): void {
	activity.isExpanded = !activity.isExpanded;
	markFoldChange();
	group.refresh?.();
}

function expandedThinkingOwner(activity: ThinkingRecord, host: AssistantInternals): AssistantInternals | undefined {
	const source = thinkingOwners.get(activity);
	// Fullscreen keeps its deliberate per-row disclosure, independent of Ctrl+O.
	if (!paintingMainScreen) return activity.isExpanded ? source?.owner ?? host : undefined;

	// Automatic disclosure cannot borrow the group's host or an earlier click.
	if (paintingMainScreen.mode !== "regular" || isViewportTUI(paintingMainScreen)) return;
	if (!liveState.globalExpanded || source?.owner.hideThinkingBlock !== false) return;
	const block = source.owner.lastMessage?.content[source.index];
	if (block?.type !== "thinking" || (block.redacted !== undefined && block.redacted !== false)) return;
	if (block.thinking === activity.output) return source.owner;
}

interface ThinkingCache {
	owner: AssistantInternals;
	output: string;
	streaming: boolean;
	theme: MarkdownTheme;
	displayTheme: ReturnType<typeof getLatestTheme>;
	render: Markdown["render"];
	inline: unknown;
	markdown: Markdown;
}

// The activity, not the temporary group component, survives fold refreshes.
// A weak key also releases the native block cache when the transcript is replaced.
let thinkingCache = new WeakMap<ThinkingRecord, ThinkingCache>();

function thinkingMarkdown(
	activity: ThinkingRecord,
	owner: AssistantInternals,
	displayTheme: ReturnType<typeof getLatestTheme>,
): Markdown {
	const cached = thinkingCache.get(activity);
	const render = Markdown.prototype.render;
	const inline = Reflect.get(Markdown.prototype, "renderInlineTokens");
	if (
		cached &&
		cached.owner === owner &&
		cached.theme === owner.markdownTheme &&
		cached.displayTheme === displayTheme &&
		cached.render === render &&
		cached.inline === inline
	) {
		if (cached.output !== activity.output || cached.streaming !== owner.isStreaming) {
			// Keep Pi's per-block reuse, but re-run the transform on stream end
			// even if the last delta contained no additional text.
			cached.markdown.setText(activity.output.trim());
			cached.output = activity.output;
			cached.streaming = owner.isStreaming;
		}
		return cached.markdown;
	}
	const markdown = createThought(activity, owner, displayTheme);
	thinkingCache.set(activity, {
		owner,
		output: activity.output,
		streaming: owner.isStreaming,
		theme: owner.markdownTheme,
		displayTheme,
		render,
		inline,
		markdown,
	});
	return markdown;
}

export function createThought(
	activity: ThinkingRecord,
	owner: AssistantInternals,
	displayTheme = getLatestTheme(),
): Markdown {
	return new Markdown(
		activity.output.trim(),
		0,
		0,
		owner.markdownTheme,
		{ color: (text) => displayTheme.fg("thinkingText", text), italic: true },
		{
			transform: (markdown, availableWidth) => transformMarkdown(owner.markdownTransformers, markdown, {
				messageType: "assistant-thinking",
				isStreaming: owner.isStreaming,
				availableWidth,
				messageId: owner.messageId,
				timestamp: owner.timestamp,
			}),
		},
	);
}

// The preview is a rolling tail, not the full tool/thought. Even unchanged
// visible rows can be a later occurrence after more output arrives.
const previews = new WeakMap<object, { output: string }>();

export interface PaintedPreview {
	source: object;
	output: string;
	first: number;
	count: number;
	path: readonly Component[];
}

// Only the open group contributes a preview. Scope the observation to the
// renderer's synchronous layout pass, not unrelated render() calls or sessions.
let reportPreview: ((preview: PaintedPreview) => void) | undefined;

export function capturePreview(paint: () => void, report: (preview: PaintedPreview) => void): void {
	const previous = reportPreview;
	reportPreview = report;
	try {
		paint();
	} finally {
		reportPreview = previous;
	}
}

class ActivityGroupComponent extends Container {
	private groupId: number;
	private host: AssistantInternals;
	private lastLines: readonly string[] = [];
	constructor(groupId: number, host: AssistantInternals) {
		super();
		exposeRows(this, this);
		this.groupId = groupId;
		this.host = host;
	}

	// Native tool rows are invalidated by Pi, not by the summary's refresh path.
	override invalidate(): void {}

	override render(width: number): readonly string[] {
		this.clear();
		const group = turnStates.get(this.groupId);
		if (!group) return [];
		const theme = getLatestTheme();
		const items = new Map<Component, Activity>();
		const summary = createSummaryMouseRegion(new FixedLines(renderSummaryLines(group, theme, width)), group.id);
		this.addChild(identifyRows(summary, group));
		if (!group.expanded) {
			const preview = getActivePreview(group, this.host.hideThinkingBlock);
			if (preview) {
				let owner = previews.get(preview.source);
				if (!owner || owner.output !== preview.output) {
					owner = { output: preview.output };
					previews.set(preview.source, owner);
				}
				const { lines, first, count } = previewWindow(preview, theme, width);
				const body = identifyRows(new FixedLines(lines), owner);
				this.addChild(body);
				reportPreview?.({
					source: preview.source,
					output: preview.output,
					first,
					count,
					path: [this.host, this.host.contentContainer, this, body],
				});
			}
		} else {
			for (const activity of group.activities) {
				const before = this.children.length;
				if (activity.type === "tool") {
					const view = toolViews.get(activity.key);
					const tool = group.tools.get(activity.key);
					if (view) this.addChild(view);
					else if (tool) this.addChild(new Text(toolHeader(tool), 0, 0));
				} else if (activity.type === "error") {
					this.addChild(new Spacer(1));
					// Text wraps the complete diagnostic; only the summary is folded.
					this.addChild(identifyRows(new Text(theme.fg("error", `Error: ${activity.output}`), 0, 0), activity));
				} else if (activity.type === "custom") {
					// The captured view carries the component's own leading spacer and box.
					if (activity.view) this.addChild(activity.view);
					else {
						this.addChild(new Spacer(1));
						this.addChild(new Text(safeThemeFg("customMessageLabel", `[${activity.label}]`), 0, 0));
					}
				} else if (activity.type === "customEntry") {
					// Archival entries without a renderer never bind a view; stay invisible.
					if (activity.view) this.addChild(activity.view);
				} else if (activity.type === "notification") {
					// The snapshot includes the status line's leading spacer.
					this.addChild(activity.view);
				} else {
					this.addChild(new Spacer(1));
					const owner = expandedThinkingOwner(activity, this.host);
					const content = owner
						? thinkingMarkdown(activity, owner, theme)
						: new Text(theme.italic(theme.fg("thinkingText", t("activity.thinkingPending"))), 0, 0);
					const region = createRenderedMouseRegion(content, (event, line) => {
						if (event.button !== "left" || event.type !== "click") return;
						const blank = handleBlankTurnClick(event, line, group.id);
						if (blank) return blank;
						toggleThought(group, activity);
						return disclosureHit();
					});
					// A placeholder is not the thought, even if its label happens to match.
					this.addChild(identifyRows(region, owner ? activity : content));
				}
				if (this.children.length > before) items.set(this.children.at(-1)!, activity);
			}
		}
		this.lastLines = super.render(width);
		recordGroup(this, group, items, width, this.lastLines);
		return this.lastLines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const result = super.handleMouse(event);
		if (result) return result;
		const group = turnStates.get(this.groupId);
		if (!group?.expanded || !handleBlankTurnClick(event, this.lastLines[event.y], group.id)) return undefined;
		return {
			handled: true,
			target: {
				component: this,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}
}

// Pi does not expose an assistant renderer hook. Keep private-field access in this adapter only.
interface AssistantInternals extends Component {
	contentContainer: Container;
	hideThinkingBlock: boolean;
	markdownTheme: MarkdownTheme;
	hiddenThinkingLabel: string;
	outputPad: number;
	markdownTransformers: readonly MarkdownTransformer[];
	messageId?: string;
	timestamp?: string;
	lastMessage?: AssistantMessage;
	isStreaming: boolean;
}

function createSlice(owner: AssistantInternals): AssistantMessageComponent {
	return new AssistantMessageComponent(
		undefined, true, owner.markdownTheme, owner.hiddenThinkingLabel, owner.outputPad,
		owner.markdownTransformers, owner.messageId, owner.timestamp,
	);
}

interface AssistantSlice {
	component: AssistantMessageComponent;
	content: Container;
	text: string;
	streaming: boolean;
	attached: boolean;
}

interface AssistantSliceCache {
	state: MessageState;
	hideThinkingBlock: boolean;
	outputPad: number;
	slices: Map<number, AssistantSlice>;
}

interface ToolInternals {
	rendererState: object;
	toolCallId: string;
	updateDisplay(): void;
}

// Pi passes the same message object through the live event and UI write. On replay it
// creates a new object but supplies the session entry ID separately.
interface CustomInternals {
	message?: object;
	messageId?: string;
	rebuild(): void;
}

export function installActivityComponents(): () => void {
	const assistantPrototype = AssistantMessageComponent.prototype;
	const toolPrototype = ToolExecutionComponent.prototype;
	const toolInternals = toolPrototype as unknown as ToolInternals;
	const originalUpdate = assistantPrototype.updateContent;
	const originalAssistantInvalidate = assistantPrototype.invalidate;
	const originalRender = toolPrototype.render;
	const originalMouse = toolPrototype.handleMouse;
	const originalDisplay = toolInternals.updateDisplay;
	const originalExpanded = toolPrototype.setExpanded;
	const previousExpanded = Object.getOwnPropertyDescriptor(assistantPrototype, "setExpanded");
	const sliceCaches = new WeakMap<AssistantMessageComponent, AssistantSliceCache>();
	const refreshes = new WeakMap<AssistantMessageComponent, () => void>();
	const mountedTools = new WeakMap<ToolExecutionComponent, Component>();

	// Pi can remount the same assistant tree on a different screen without replay.
	// Only the main screen's synchronous render pass may use global disclosure.
	const disposeMainRender = wrapMethod<TuiMainScreen, [number], readonly string[]>(
		TuiMainScreen.prototype, "render", function (next, width) {
			const previous = paintingMainScreen;
			paintingMainScreen = this;
			try {
				return next(width);
			} finally {
				paintingMainScreen = previous;
			}
		},
	);

	const setExpanded = function (this: AssistantMessageComponent, value: boolean): void {
		setAllGlobalExpanded(value);
	};
	Object.defineProperty(assistantPrototype, "setExpanded", { configurable: true, writable: true, value: setExpanded });

	// Keep the native child broadcast in order with tool updates. Before the first
	// assistant mounts, no child receives it, so also observe Pi's committed value.
	const mode = InteractiveMode.prototype;
	const disposeExpansion = typeof Reflect.get(mode, "setToolsExpanded") === "function"
		? wrapMethod<{ toolOutputExpanded: boolean }, [boolean], void>(mode, "setToolsExpanded", function (next, value) {
			const previous = this.toolOutputExpanded;
			next(value);
			if (previous !== this.toolOutputExpanded) setAllGlobalExpanded(this.toolOutputExpanded);
		})
		: undefined;

	const update = function (this: AssistantMessageComponent, message: AssistantMessage, streaming?: boolean): void {
		const state = getMessageState(message);
		if (!state) {
			assistants.delete(this);
			sliceCaches.delete(this);
			originalUpdate.call(this, message, streaming);
			return;
		}
		const internals = this as unknown as AssistantInternals;
		const isStreaming = streaming ?? internals.isStreaming;
		// Retain native stop diagnostics. Claimed errors render in the activity
		// timeline instead, so they must not also appear below the collapsed group.
		originalUpdate.call(
			this,
			{ ...message, content: message.content.filter((block) => block.type === "toolCall") },
			isStreaming,
		);
		const diagnostics = [...internals.contentContainer.children];
		internals.contentContainer.clear();
		internals.lastMessage = message;
		let cache = sliceCaches.get(this);
		// Follow Pi's actual transition on the source message, not the group host.
		// While hidden, an explicit click must survive later deltas and redraws.
		const enteringHidden = cache?.state === state && !cache.hideThinkingBlock && internals.hideThinkingBlock;
		for (const [index, block] of state.blocks) {
			if (block === "text" || block.type !== "thinking") continue;
			if (enteringHidden) block.isExpanded = false;
			thinkingOwners.set(block, { owner: internals, index });
		}
		// Pi constructs Markdown with its output padding. A new message or a
		// changed padding must not inherit the old slice's native Markdown slots.
		if (!cache || cache.state !== state || cache.outputPad !== internals.outputPad) {
			cache = {
				state,
				hideThinkingBlock: internals.hideThinkingBlock,
				outputPad: internals.outputPad,
				slices: new Map(),
			};
			sliceCaches.set(this, cache);
		} else {
			cache.hideThinkingBlock = internals.hideThinkingBlock;
		}
		const previousSlices = cache.slices;
		const slices = new Map<number, AssistantSlice>();
		cache.slices = slices;
		let refresh = refreshes.get(this);
		if (!refresh) {
			// A fold refresh changes placement, not Markdown styling. Avoid Pi's
			// full invalidation, which would drop the unchanged slices' render caches.
			refresh = () => {
				if (internals.lastMessage) update.call(this, internals.lastMessage);
			};
			refreshes.set(this, refresh);
		}
		state.refresh = refresh;
		const binding: AssistantBinding = {
			component: this, state, content: internals.contentContainer, parts: new Map(),
			diagnostics: state.error ? [] : diagnostics,
			current: () => assistants.get(this) === binding && sources.get(state) === binding &&
				this.children.includes(binding.content) && state.refresh === refresh &&
				internals.lastMessage === message && getMessageState(message) === state,
			text(index, width) {
				const block = message.content[index];
				if (state.blocks.get(index) !== "text" || block?.type !== "text") return [];
				// Use Pi's original single-block renderer on a fresh, detached slice.
				const slice = createSlice(internals);
				originalUpdate.call(slice, { ...message, content: [block], stopReason: "stop" }, isStreaming);
				return slice.render(width);
			},
		};
		assistants.set(this, binding);
		sources.set(state, binding);
		const process = state.process;
		const fold = process?.fold;
		if (process && fold?.anchorMessageId === state.id) {
			internals.contentContainer.addChild(new Spacer(1));
			binding.header = createProcessFoldHeader(process);
			internals.contentContainer.addChild(binding.header);
		}
		const body = new Container();
		if (process && fold && process.expanded) {
			binding.body = body;
			binding.wrapper = exposeRows(createProcessFoldBody(body, process), body);
			internals.contentContainer.addChild(binding.wrapper);
		}
		for (let index = 0; index < state.parts.length; index++) {
			const part = state.parts[index];
			const isFinal = fold?.finalMessageId === state.id && index >= fold.finalPartIndex;
			const previous = part.type === "text" ? previousSlices.get(part.index) : undefined;
			if (fold && !isFinal && !process?.expanded) {
				if (part.type === "text" && previous && message.content[part.index]?.type === "text") {
					previous.attached = false;
					slices.set(part.index, previous);
				}
				continue;
			}
			const container = fold && !isFinal ? body : internals.contentContainer;
			if (fold?.finalMessageId === state.id && index === fold.finalPartIndex) {
				container.addChild(new Spacer(1));
				binding.separator = createProcessFoldSeparator();
				container.addChild(binding.separator);
			}
			if (part.type === "group") {
				const group = turnStates.get(part.groupId);
				if (!group) continue;
				group.refresh = refresh;
				container.addChild(new Spacer(1));
				const view = new ActivityGroupComponent(group.id, internals);
				binding.parts.set(part, view);
				container.addChild(view);
			} else {
				const block = message.content[part.index];
				if (block?.type !== "text") continue;
				let slice = previous;
				if (!slice) {
					const component = createSlice(internals);
					slice = {
						component,
						content: (component as unknown as AssistantInternals).contentContainer,
						text: block.text,
						streaming: isStreaming,
						attached: true,
					};
				}
				// Calling Pi's native update on the same slice reuses its Markdown
				// slot; skipping unchanged input also keeps its rendered line cache.
				if (!previous || slice.text !== block.text || slice.streaming !== isStreaming) {
					originalUpdate.call(slice.component, { ...message, content: [block], stopReason: "stop" }, isStreaming);
					slice.text = block.text;
					slice.streaming = isStreaming;
				}
				slice.attached = true;
				slices.set(part.index, slice);
				binding.parts.set(part, slice.content);
				container.addChild(slice.content);
			}
		}
		// Cancellation and length notices keep their native standalone presentation.
		if (!state.error) {
			for (const diagnostic of diagnostics) internals.contentContainer.addChild(diagnostic);
		}
	};
	assistantPrototype.updateContent = update;
	const invalidateAssistant = function (this: AssistantMessageComponent): void {
		const cache = sliceCaches.get(this);
		// Invalidate at the source, including hidden thoughts and thoughts whose
		// group is mounted in an earlier assistant message.
		for (const block of cache?.state.blocks.values() ?? []) {
			if (block !== "text" && block.type === "thinking") thinkingCache.delete(block);
		}
		for (const slice of cache?.slices.values() ?? []) {
			// Pi only invalidates mounted children; hidden slices still need to
			// see theme/etc. invalidation before they are shown again.
			if (!slice.attached) slice.content.invalidate();
		}
		originalAssistantInvalidate.call(this);
	};
	assistantPrototype.invalidate = invalidateAssistant;

	const display = function (this: ToolExecutionComponent): void {
		// Publish each component only on its first binding. A replayed component
		// or a retired empty-id placeholder may still receive a late invalidation.
		if (mountedTools.has(this)) {
			const view = mountedTools.get(this)!;
			forgetPaint(view);
			return originalDisplay.call(this);
		}
		const { rendererState, toolCallId } = this as unknown as ToolInternals;
		// Bind before Pi invokes renderCall/renderResult with this rendererState.
		const id = bindRenderer(rendererState, toolCallId);
		originalDisplay.call(this);
		if (id === undefined) return;
		const turnId = toolCallTurnMap.get(id);
		if (turnId === undefined) return;
		const region = createRenderedMouseRegion({
			render: (width) => originalRender.call(this, width),
			handleMouse: (event) => originalMouse.call(this, event),
			invalidate: () => this.invalidate(),
		}, (event, line) => handleBlankTurnClick(event, line, toolCallTurnMap.get(id) ?? turnId));
		// Native mouse dispatch runs first and retains its exact target/box
		// coordinates. The fallback covers padding outside the child regions.
		const view = Object.assign(region, { setExpanded: (value: boolean) => originalExpanded.call(this, value) });
		mountedTools.set(this, view);
		nativeTools.set(view, this);
		toolViews.set(id, view);
	};
	toolInternals.updateDisplay = display;
	const render = function (this: ToolExecutionComponent, width: number): readonly string[] {
		return mountedTools.has(this) ? [] : originalRender.call(this, width);
	};
	toolPrototype.render = render;

	// ── CustomMessageComponent: claimed notes render empty in place and reappear inside the group ──
	// The class defines neither render nor handleMouse, so the captured originals are
	// Container's; deleting our own render property on dispose restores the inheritance.
	const customPrototype = CustomMessageComponent.prototype as unknown as CustomInternals;
	const originalCustomRebuild = customPrototype.rebuild;
	const inheritedCustomRender = CustomMessageComponent.prototype.render;
	const inheritedCustomMouse = CustomMessageComponent.prototype.handleMouse;
	const originalCustomSetExpanded = CustomMessageComponent.prototype.setExpanded;

	const captureCustomView = (component: CustomMessageComponent) => {
		const { message, messageId } = component as unknown as CustomInternals;
		const record = message && customClaims.get(messageId ?? message);
		if (!record || record.view) return;
		record.view = {
			render: (width) => inheritedCustomRender.call(component, width),
			handleMouse: (event: TuiMouseEvent) => inheritedCustomMouse.call(component, event),
			invalidate: () => component.invalidate(),
			setExpanded: (value) => originalCustomSetExpanded.call(component, value),
		};
		cards.set(record.view, component);
	};

	const customRebuild = function (this: CustomMessageComponent): void {
		const { message, messageId } = this as unknown as CustomInternals;
		const view = message && customClaims.get(messageId ?? message)?.view;
		if (view && cards.get(view) === this) forgetPaint(view);
		originalCustomRebuild.call(this);
		captureCustomView(this);
	};
	customPrototype.rebuild = customRebuild;

	const customRender = function (this: CustomMessageComponent, width: number): readonly string[] {
		const { message, messageId } = this as unknown as CustomInternals;
		const record = message && customClaims.get(messageId ?? message);
		if (!record) return inheritedCustomRender.call(this, width);
		if (!record.view) {
			// The component can precede the claim on session reload; capture lazily and
			// refresh the group once the real view exists.
			captureCustomView(this);
			queueMicrotask(() => record.refresh?.());
		}
		return [];
	};
	CustomMessageComponent.prototype.render = customRender;

	return () => {
		disposeExpansion?.();
		disposeMainRender();
		thinkingCache = new WeakMap();
		if (assistantPrototype.updateContent === update) assistantPrototype.updateContent = originalUpdate;
		if (assistantPrototype.invalidate === invalidateAssistant) assistantPrototype.invalidate = originalAssistantInvalidate;
		if (toolPrototype.render === render) toolPrototype.render = originalRender;
		if (toolInternals.updateDisplay === display) toolInternals.updateDisplay = originalDisplay;
		if (customPrototype.rebuild === customRebuild) customPrototype.rebuild = originalCustomRebuild;
		if (Object.getOwnPropertyDescriptor(CustomMessageComponent.prototype, "render")?.value === customRender)
			Reflect.deleteProperty(CustomMessageComponent.prototype, "render");
		if (Object.getOwnPropertyDescriptor(assistantPrototype, "setExpanded")?.value === setExpanded) {
			if (previousExpanded) Object.defineProperty(assistantPrototype, "setExpanded", previousExpanded);
			else Reflect.deleteProperty(assistantPrototype, "setExpanded");
		}
	};
}
