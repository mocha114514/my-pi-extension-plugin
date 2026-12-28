import type { ToolExecutionComponent, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";

type Call = NonNullable<ToolRenderers["renderCall"]>;
type Result = NonNullable<ToolRenderers["renderResult"]>;

interface Presentation {
	name: string;
	call: Component;
	nativeCall: Component;
	nativeResult?: Component;
	result?: Component;
	compact(): Component;
	expand(state: object): Component;
	output?(state: object): Component;
}

// Capture only the display inputs actually accepted by our built-in renderer.
// Do not consult tool records for output: those predate downstream filtering.
const presentations = new WeakMap<object, Presentation>();

export function bindCall(
	name: string,
	render: Call,
	[args, theme, context]: Parameters<Call>,
	call: Component,
	nativeCall: Component,
	compact: () => Component,
): void {
	presentations.set(context.state, {
		name, call, nativeCall, compact,
		expand: state => render(args, theme, {
			...context, state, expanded: true, lastComponent: undefined, invalidate() {},
			// A detached view must not start an edit file preview or a shell clock.
			argsComplete: name === "edit" ? false : context.argsComplete,
			executionStarted: false,
		}),
	});
}

export function bindResult(
	render: Result,
	[result, options, theme, context]: Parameters<Result>,
	displayed: Component,
	native: Component,
): void {
	const view = presentations.get(context.state);
	if (!view) return;
	view.result = displayed;
	view.nativeResult = native;
	view.output = state => render(result, { ...options, expanded: true }, theme, {
		...context, state, expanded: true, lastComponent: undefined, invalidate() {},
		executionStarted: false,
	});
}

/** A name alone doesn't establish that a downstream renderer is a Pi built-in.
 * Accept only detached trees of ordinary presentation primitives. In particular
 * never render an opaque card returned again by a singleton factory. */
function presentationTree(root: Component, visit?: (component: Component) => boolean): boolean {
	if (visit && !visit(root)) return false;
	if (root instanceof Text) return root.render === Text.prototype.render;
	if (root instanceof Spacer) return root.render === Spacer.prototype.render;
	return (root instanceof Container && root.render === Container.prototype.render ||
		root instanceof Box && root.render === Box.prototype.render) &&
		root.children.every(child => presentationTree(child, visit));
}

export function toolPresentation(component: ToolExecutionComponent) {
	const source = Reflect.get(component, "rendererState");
	const view = presentations.get(source);
	if (!view || Reflect.get(component, "argsPending") || Reflect.get(component, "hideComponent")) return;
	// The wrapper must still be Pi's actual call/result. An outer extension can
	// discard or replace a downstream component, including with an empty card.
	if (Reflect.get(component, "callRendererComponent") !== view.call ||
		Reflect.get(component, "resultRendererComponent") !== view.result) return;
	if (!presentationTree(view.nativeCall) || view.nativeResult && !presentationTree(view.nativeResult)) return;
	return view;
}

export function projectTool(view: Presentation, width: number, expanded: boolean): readonly string[] | undefined {
	try {
		// A fresh outer box may still contain shared native children.
		const live = new Set<Component>();
		const remember = (child: Component) => { live.add(child); return true; };
		presentationTree(view.nativeCall, remember);
		if (view.nativeResult) presentationTree(view.nativeResult, remember);
		const detached = (child: Component) => !live.has(child);
		const state = {};
		const call = expanded ? view.expand(state) : view.compact();
		// The edit result writes the authorized diff into its own detached call.
		const result = expanded ? view.output?.(state) : undefined;
		if (!presentationTree(call, detached) || result && !presentationTree(result, detached)) return;
		const rows = ["", ...call.render(width)];
		if (result) for (const row of result.render(width)) rows.push(row);
		return rows;
	} catch {
		// A failed renderer is not permission to fall back to the raw result.
		return;
	}
}
