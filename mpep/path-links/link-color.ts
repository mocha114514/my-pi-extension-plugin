// Let Pi render the whole inline run. Suppress only inherited foreground inside
// link labels so the native theme.link wrapper supplies the visible color.

import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { decodePathHref, PATH_HREF_PREFIX, tagLinkRuns, type LinkRun } from "./paths.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";

const patchSlot = Symbol.for("mpep.path-links.link-color");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

interface InlineStyleContext {
	applyText(text: string): string;
	stylePrefix: string;
}

interface InlineToken {
	type: string;
	href?: string;
	tokens?: InlineToken[];
}

interface MarkdownInternals {
	theme: MarkdownTheme;
	getDefaultInlineStyleContext(): InlineStyleContext;
	renderInlineTokens(tokens: InlineToken[], styleContext?: InlineStyleContext): string;
}

// Pi themes emit the foreground separately from other SGR styles.
const FOREGROUND_SGR = /\x1b\[(?:3[0-7]|39|9[0-7]|38;5;\d+|38;2;\d+;\d+;\d+)m/g;

function withoutForeground(context: InlineStyleContext): InlineStyleContext {
	return {
		applyText: (text) => context.applyText(text).replace(FOREGROUND_SGR, ""),
		stylePrefix: context.stylePrefix.replace(FOREGROUND_SGR, ""),
	};
}

interface LinkScope {
	fullscreen(): boolean;
}

export function installMarkdownLinkColor(scope?: LinkScope): () => void {
	patches[patchSlot]?.();
	const linkLabels = new WeakSet<InlineToken[]>();
	// A token keeps its identity through Pi's cached re-renders and soft wraps.
	const runIds = new WeakMap<InlineToken, number>();
	let nextRunId = 0;
	const unwrap = wrapMethod<MarkdownInternals, Parameters<MarkdownInternals["renderInlineTokens"]>, string>(
		Markdown.prototype,
		"renderInlineTokens",
		function (next, tokens, styleContext) {
			const context = linkLabels.has(tokens)
				? withoutForeground(styleContext ?? this.getDefaultInlineStyleContext())
				: styleContext;
			if (!tokens.some((token) => token.type === "link")) return next(tokens, context);

			// Pi renders the label *before* resolving its href. Resolve once here so
			// a missing target keeps exactly the surrounding text's foreground.
			// The scoped theme is private to this synchronous call, never installed
			// on the shared theme or written into Pi's cached Markdown tokens.
			const theme = this.theme;
			const fullscreen = scope?.fullscreen() ?? false;
			const resolved = new Map<string, string | undefined>();
			const added: InlineToken[][] = [];
			const runs = new Map<string, LinkRun[]>();
			for (const token of tokens) {
				if (token.type !== "link" || token.href === undefined) continue;
				const href = token.href;
				if (!resolved.has(href)) {
					// Never opt unknown URI schemes into terminal activation. The
					// private protocol is meaningful only with our local opener attached.
					let url: string | undefined;
					if (href.startsWith(PATH_HREF_PREFIX)) {
						if (fullscreen && decodePathHref(href)) url = href;
					} else {
						const native = theme.resolveLink ? theme.resolveLink(href) : href;
						if (native && /^(https?|mailto|file):/i.test(native)) url = native;
					}
					resolved.set(href, url);
				}
				const url = resolved.get(href);
				if (!url) continue;
				if (fullscreen) {
					const id = runIds.get(token) ?? ++nextRunId;
					runIds.set(token, id);
					const entries = runs.get(url) ?? [];
					entries.push({ id, href });
					runs.set(url, entries);
				}
				if (!token.tokens || linkLabels.has(token.tokens)) continue;
				linkLabels.add(token.tokens);
				added.push(token.tokens);
			}
			this.theme = {
				...theme,
				resolveLink: (href) => resolved.has(href) ? resolved.get(href) : theme.resolveLink?.(href),
				linkUrl: (text) => {
					// When showLinkUrls is enabled, print the original path, not
					// our percent-encoded transport address.
					const href = text.slice(2, -1);
					const path = href.startsWith(PATH_HREF_PREFIX) ? decodePathHref(href) : undefined;
					return theme.linkUrl(path ? " (" + path + ")" : text);
				},
			};
			try {
				const rendered = next(tokens, context);
				return runs.size ? tagLinkRuns(rendered, runs) : rendered;
			} finally {
				this.theme = theme;
				for (const label of added) linkLabels.delete(label);
			}
		},
	);

	const dispose = () => {
		unwrap();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
