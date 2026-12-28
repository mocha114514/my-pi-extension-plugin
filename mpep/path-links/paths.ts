// Keep Markdown context, presentation, and OSC 8 transport separate from path recognition.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { markdownSpans } from "./markdown-spans.ts";
import {
	classifyToken,
	GIT_BASH_DRIVE,
	isCompletePath,
	LINE_SUFFIX,
	scanText,
	WIN_DRIVE,
	type CollapseMode,
	type CollapsibleToken,
} from "./recognition.ts";

export { isAbsoluteImagePath, isCompletePath, looksLikePathToken, type CollapseMode, type CollapsibleToken } from "./recognition.ts";

export const PATH_HREF_PREFIX = "mpep-path:";

const IS_WINDOWS = process.platform === "win32";
// Pi's OSC 8 renderer does not link destinations longer than this.
export const MAX_HREF_LENGTH = 8192;

const INLINE_MARKER = /`+|\$\$|\\(?:\(|\[)|\$/g;
const PENDING_MATH = /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/;
const EDITOR_LINK = /!?\[(?:[^\[\]\\]|\\.)*\]\((?:<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
const ANGLE_AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*>/g;
const REFERENCE_LINK = /!?\[[^\[\]]*\]\[[^\[\]]*\]/g;
const OSC8 = /\x1b\]8;([^;]*);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

export type PathMarkdownMode = "regular" | "fullscreen" | "fallback";

export function resolveOpenTarget(path: string): string {
	if (path.startsWith("~/") || path.startsWith("~\\")) return `${homedir()}${path.slice(1)}`;
	return path;
}

export function decodePathHref(href: string | undefined): string | undefined {
	if (!href) return undefined;
	if (href.startsWith(PATH_HREF_PREFIX)) {
		try {
			const encoded = href.slice(PATH_HREF_PREFIX.length);
			const source = decodeURIComponent(encoded);
			// Only accept our single, canonical encoding. Never reinterpret an
			// invalid escape as a different literal path in the system opener.
			return encodeURIComponent(source) === encoded && isLocalSource(source) ? source : undefined;
		} catch {
			return undefined;
		}
	}
	if (/^file:/i.test(href)) {
		try {
			return fileURLToPath(href);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function isWebHref(href: string | undefined): boolean {
	return !!href && /^(?:https?:|mailto:|file:|ftp:)/i.test(href);
}

export function normalizeWebUrl(raw: string): string {
	return /^www\./i.test(raw) ? `https://${raw}` : raw;
}

export function displayName(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, "");
	const parts = trimmed.split(/[\\/]/);
	const last = parts.at(-1);
	return last && last.length > 0 ? last : path;
}

export function displayNameForUrl(raw: string): string {
	const href = normalizeWebUrl(raw);
	if (/^mailto:/i.test(href)) return href.slice("mailto:".length);
	try {
		const url = new URL(href);
		const last = url.pathname.split("/").filter(Boolean).at(-1);
		if (last) {
			try {
				const decoded = decodeURIComponent(last);
				// A label is re-lexed as Markdown. Keep structural/control escapes
				// encoded; decoding ordinary Unicode (including CJK) is still useful.
				if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(decoded)) return last;
				// Only newly decoded punctuation matters. A literal underscore in
				// the URL must not prevent decoding adjacent Unicode characters.
				for (const escape of last.matchAll(/%([0-7][a-f0-9])/gi)) {
					const char = String.fromCharCode(Number.parseInt(escape[1]!, 16));
					if ("[]\\*_`~<>|$&".includes(char)) return last;
				}
				return decoded;
			} catch {
				return last;
			}
		}
		return url.hostname || raw;
	} catch {
		return displayName(raw);
	}
}

function markdownDestination(href: string): string {
	return href.includes("://") || /[\s()]/.test(href) ? `<${href}>` : href;
}

// Pi runs its source transformers synchronously inside Markdown.render. Only
// that call can register generated labels; an unmounted renderer gets ordinary
// Markdown, with no private title, control characters or other metadata.
type LabelWriter = (link: string, literal?: string, positionedPath?: string) => string;
let writeLabel: LabelWriter | undefined;

export function withLabelWriter<T>(writer: LabelWriter, render: () => T): T {
	const previous = writeLabel;
	writeLabel = writer;
	try {
		return render();
	} finally {
		writeLabel = previous;
	}
}

function automaticLink(name: string, destination: string, original: string): string {
	// Preserve the old Markdown fallback. Nested brackets can become reference
	// links, and Pi reads a backslash-bracket as math in user messages.
	const fallback = name.replace(/[\[\]]/g, "");
	if (!fallback) return `[${original}](${destination})`;
	const link = `[${fallback}](${destination})`;
	// A regular native file URL omits the position. Keep the spelling in
	// the existing run metadata, never in the URL or a guessed title suffix.
	const positionedPath = destination.startsWith("<file:") && LINE_SUFFIX.test(original) && !/^file:/i.test(original);
	const literal = /[\[\]_*~`$]/.test(name) ? name : undefined;
	if (writeLabel && (positionedPath || literal)) return writeLabel(link, literal, positionedPath ? original : undefined);
	return link;
}

export function toMarkdownLink(path: string, mode: PathMarkdownMode = "fullscreen"): string {
	const href = encodePathHref(path, mode);
	return href ? automaticLink(displayName(path), markdownDestination(href), path) : path;
}

export function toWebMarkdownLink(url: string, mode: PathMarkdownMode = "fullscreen"): string {
	const href = normalizeWebUrl(url);
	if (href.length > MAX_HREF_LENGTH || /[<>\x00-\x1f\x7f]/.test(href)) return url;
	if (mode === "regular" && /^https?:\/\//i.test(href)) {
		// Angle autolinks keep the address literal, even with Markdown punctuation.
		// A bare www address needs a separate label to keep https:// off screen.
		return url === href ? `<${href}>` : automaticLink(url, `<${href}>`, href);
	}
	return automaticLink(displayNameForUrl(href), `<${href}>`, href);
}

type Range = { start: number; end: number };

// For each possible start of a bare destination, remember the first space or
// unmatched ')'. An opening '(' jumps over its entire balanced group. Working
// backwards keeps a long stream of unfinished '[x](' candidates linear.
function destinationStops(line: string): Int32Array {
	const stop = new Int32Array(line.length + 1);
	stop[line.length] = line.length;
	for (let i = line.length - 1; i >= 0; i--) {
		const char = line[i]!;
		if (char === "\\" && /[()\\]/.test(line[i + 1] ?? "")) {
			stop[i] = stop[i + 2]!;
		} else if (char === "(") {
			const close = stop[i + 1]!;
			stop[i] = line[close] === ")" ? stop[close + 1]! : line.length;
		} else {
			stop[i] = char === ")" || char <= " " ? i : stop[i + 1]!;
		}
	}
	return stop;
}

// Recognize complete single-line inline links, not arbitrary bracketed prose.
// Keep the source offsets; Pi still owns decoding, rendering and resolution.
function inlineLinkRanges(line: string): Range[] {
	if (!line.includes("](") || !line.includes("[")) return [];
	const stops = destinationStops(line);
	const angle = /<(?:\\.|[^<>\\])*>/y;
	// Pi and the old flat matcher accept a literal '(' when the only ')'
	// ends the word. Never look past another label on a failed candidate.
	const flat = /[^)\s\[\]\\<>]+\)(?=\s|$)/y;
	const title = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)/y;
	const spaces = /[ \t]*/y;
	function skipSpaces(index: number): number {
		spaces.lastIndex = index;
		spaces.test(line);
		return spaces.lastIndex;
	}

	function linkEnd(index: number): number | undefined {
		const start = skipSpaces(index);
		let end = stops[start]!;
		if (line[start] === "<") {
			angle.lastIndex = start;
			if (!angle.test(line)) return;
			end = angle.lastIndex;
		} else if (end === line.length) {
			flat.lastIndex = start;
			return flat.test(line) ? flat.lastIndex : undefined;
		}
		let close = skipSpaces(end);
		if (close > end && line[close] !== ")") {
			title.lastIndex = close;
			if (!title.test(line)) return;
			close = skipSpaces(title.lastIndex);
		}
		if (line[close] === ")") return close + 1;
	}

	const ranges: Range[] = [];
	const labels: number[] = [];
	const code = line.includes("`") ? splitInline(line).filter(s => s.kind === "code") : [];
	let span = 0;
	for (let i = 0; i < line.length; i++) {
		if (code[span]?.start === i) {
			i += code[span++]!.raw.length - 1;
		} else if (line[i] === "\\") {
			i++;
		} else if (line[i] === "`") {
			// Paired codespans were skipped above; a stray backtick breaks a label.
			labels.length = 0;
		} else if (line[i] === "[") {
			// Pi 1.11 allows one level of bracket groups in a label (including
			// a linked image). Do not promote deeper unmatched outer brackets.
			if (labels.length === 2) labels.shift();
			labels.push(i);
		} else if (line[i] === "]") {
			const start = labels.pop();
			if (start === undefined || line[i + 1] !== "(") continue;
			const end = linkEnd(i + 2);
			if (end === undefined) continue;
			const image = line[start - 1] === "!" && !isEscaped(line, start - 1);
			ranges.push({ start: image ? start - 1 : start, end });
		}
	}
	// A complete outer link owns any embedded image. An invalid outer
	// candidate has no range, so its valid children remain protected.
	let covered = 0;
	return ranges.sort((a, b) => a.start - b.start).filter(({ start, end }) => {
		if (start < covered) return false;
		covered = end;
		return true;
	});
}

function existingLinkRanges(line: string, mode: CollapseMode, inline: Range[]): Range[] {
	const ranges = [...inline];
	function collect(pattern: RegExp): void {
		for (const match of line.matchAll(pattern)) {
			ranges.push({ start: match.index, end: match.index + match[0].length });
		}
	}
	if (mode === "absolute-images" && line.includes("](")) collect(EDITOR_LINK);
	if (line.includes("][")) collect(REFERENCE_LINK);
	if (line.includes("<")) collect(ANGLE_AUTOLINK);
	return ranges.sort((a, b) => a.start - b.start);
}

function displayForToken(token: CollapsibleToken): string {
	const name = token.kind === "url" ? displayNameForUrl(token.text) : displayName(token.text);
	// A bracket-only basename never had a usable Markdown label. Leave the
	// whole token alone rather than creating an empty link or an editor chip.
	return /[^\[\]]/.test(name) ? name : token.text;
}

/** Walk each inline span once. Editor coordinates always address the original
 * token; only a successful Markdown rewrite consumes the enclosing backticks.
 */
function visitTokens(
	line: string,
	mode: CollapseMode,
	visit: (token: CollapsibleToken, start: number, end: number) => void,
): void {
	// A reference definition owns its destination even if it resembles a bare path.
	if (/^ {0,3}\[[^\[\]]+\]:[ \t]/.test(line)) return;
	// Editor chips retain their original lightweight filter. For Markdown,
	// hide delimiters inside confirmed links from both inline splitting and
	// path scanning. Otherwise an escaped quote or \[ can swallow later prose.
	// Keep the brackets as word boundaries and preserve every UTF-16 offset.
	const inline = mode === "all" ? inlineLinkRanges(line) : [];
	const links = existingLinkRanges(line, mode, inline);
	const view = inline.length ? applyLineEdits(line, inline.map(({ start, end }) => ({
		start, end, text: "[" + " ".repeat(end - start - 2) + "]",
	}))) : line;
	let link = 0;
	function emit(token: CollapsibleToken, start: number, end: number): void {
		while (link < links.length && links[link]!.end <= start) link++;
		if (link < links.length && links[link]!.start < end) return;
		if (displayForToken(token) !== token.text) visit(token, start, end);
	}

	for (const segment of splitInline(view)) {
		const { raw, start } = segment;
		if (segment.kind === "math") continue;
		if (segment.kind === "code") {
			const ticks = raw.match(/^`+/)![0].length;
			const text = raw.slice(ticks, -ticks);
			// Literal link examples are code, not a single path containing slashes.
			if (mode === "all" && inlineLinkRanges(text).length) continue;
			const kind = classifyToken(text, mode, "code");
			if (!kind) continue;
			const token = { text, kind, start: start + ticks, end: start + raw.length - ticks };
			emit(token, start, start + raw.length);
			continue;
		}
		for (const token of scanText(raw, mode, raw.length === line.length)) {
			token.start += start;
			token.end += start;
			emit(token, token.start, token.end);
		}
	}
}

export function findCollapsibleTokens(
	line: string,
	mode: CollapseMode = "all",
	// Retained for existing callers. Line edges are now ordinary boundaries.
	_allowEdges?: boolean,
): CollapsibleToken[] {
	const tokens: CollapsibleToken[] = [];
	visitTokens(line, mode, (token) => tokens.push(token));
	return tokens;
}

export function collapseLineVisual(
	line: string,
	cursor?: number,
	mode: CollapseMode = "all",
	tokens: readonly CollapsibleToken[] = findCollapsibleTokens(line, mode),
): { visual: string; toLogical: number[]; toVisual: number[] } {
	const skip = new Set(
		tokens
			.filter((token) => cursor === undefined || cursor < token.start || cursor >= token.end)
			.map((token) => token.start),
	);
	const byStart = new Map(tokens.map((token) => [token.start, token]));
	let visual = "";
	const toLogical: number[] = [];
	const toVisual: number[] = [];
	let logical = 0;
	while (logical < line.length) {
		const token = byStart.get(logical);
		if (token && skip.has(logical)) {
			const display = displayForToken(token);
			const span = Math.max(1, token.end - token.start);
			const visualStart = visual.length;
			visual += display;
			for (let offset = 0; offset < display.length; offset++) {
				toLogical.push(token.start + Math.min(span - 1, Math.floor((offset * span) / display.length)));
			}
			for (let index = 0; index < span; index++) {
				toVisual[token.start + index] =
					visualStart + Math.min(display.length - 1, Math.floor((index * display.length) / span));
			}
			toVisual[token.end] = visualStart + display.length;
			logical = token.end;
			continue;
		}
		toVisual[logical] = visual.length;
		toLogical.push(logical);
		visual += line[logical] ?? "";
		logical++;
	}
	toVisual[line.length] = visual.length;
	toLogical.push(line.length);
	return { visual, toLogical, toVisual };
}

function replacementFor(token: CollapsibleToken, mode: PathMarkdownMode): string {
	if (token.kind === "url") return /^ftp:/i.test(token.text) ? token.text : toWebMarkdownLink(token.text, mode);
	return toMarkdownLink(token.text, mode);
}

interface InlineSegment {
	kind: "code" | "math" | "text";
	start: number;
	raw: string;
}

function isEscaped(line: string, index: number): boolean {
	let start = index;
	while (start > 0 && line[start - 1] === "\\") start--;
	return (index - start) % 2 === 1;
}

function findMathClose(line: string, delimiter: string, from: number): number {
	let index = line.indexOf(delimiter, from);
	while (index >= 0 && isEscaped(line, index)) index = line.indexOf(delimiter, index + delimiter.length);
	return index;
}

// Let the existing lexer decide whether the whole spelling is a path, including
// its quote and filename requirements. Only a complete [id] or (group) directory
// between path components can turn a possible math opener into a separator.
function directorySeparators(line: string): Set<number> {
	const offsets = new Set<number>();
	const directory = /(?<=\S)\\(?:\[[^\[\]()\\/]+\]|\([^\[\]()\\/]+\))(?=[\\/]\S)/g;
	for (const token of scanText(line, "all", true)) {
		if (token.kind !== "file") continue;
		for (const match of token.text.matchAll(directory)) offsets.add(token.start + match.index);
	}
	return offsets;
}

/** Scan in source order so neither backticks inside math nor math inside code can steal a span. */
function splitInline(line: string): InlineSegment[] {
	const segments: InlineSegment[] = [];
	const markers = new RegExp(INLINE_MARKER, "g");
	let separators: Set<number> | undefined;
	let cursor = 0;
	for (let match = markers.exec(line); match; match = markers.exec(line)) {
		const start = match.index;
		if (isEscaped(line, start)) continue;
		const opening = match[0];
		const bodyStart = markers.lastIndex;
		const code = opening.startsWith("`");
		let end: number;
		if (code) {
			const closing = /`+/g;
			closing.lastIndex = bodyStart;
			let run = closing.exec(line);
			while (run && run[0].length !== opening.length) run = closing.exec(line);
			if (!run) continue;
			end = closing.lastIndex;
		} else {
			// Check before looking for a close: it may belong to a later formula.
			if (IS_WINDOWS && opening.startsWith("\\") && start > cursor) {
				separators ??= directorySeparators(line);
				if (separators.has(start)) continue;
			}
			const closing = opening === "\\[" ? "\\]" : opening === "\\(" ? "\\)" : opening;
			if (opening === "$" && /^\s/.test(line.slice(bodyStart))) continue;
			const close = findMathClose(line, closing, bodyStart);
			const body = line.slice(bodyStart, close < 0 ? undefined : close);
			if (!body) continue;
			if (close < 0) {
				// Pi also treats plausible formulas without closing delimiters as pending while streaming.
				if (!opening.startsWith("\\") && (/^\d/.test(body) || !PENDING_MATH.test(body))) continue;
				end = line.length;
			} else {
				const tail = line.slice(close + closing.length);
				const joinsIdentifier = /^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(body) && /^[A-Za-z_]/.test(tail);
				if (opening === "$" && (/\s$|`/.test(body) || /^\d/.test(tail) || joinsIdentifier)) continue;
				end = close + closing.length;
			}
		}
		if (start > cursor) segments.push({ start: cursor, kind: "text", raw: line.slice(cursor, start) });
		segments.push({ start, kind: code ? "code" : "math", raw: line.slice(start, end) });
		cursor = end;
		markers.lastIndex = end;
	}
	if (cursor < line.length) segments.push({ start: cursor, kind: "text", raw: line.slice(cursor) });
	return segments;
}

function applyLineEdits(line: string, edits: Array<{ start: number; end: number; text: string }>): string {
	if (edits.length === 0) return line;
	let out = "";
	let cursor = 0;
	for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
		// Overlapping candidates keep the leftmost one.
		if (edit.start < cursor) continue;
		out += line.slice(cursor, edit.start) + edit.text;
		cursor = edit.end;
	}
	return out + line.slice(cursor);
}

// Only repair the previously supported simple www form, never a prefix of a
// more complex link (e.g. the first ')' of a balanced destination).
const SIMPLE_WWW_LINK = /^\[((?:[^\[\]\\]|\\.)*)\]\((<www\.[^>]+>|www\.[^)\s]*)((?:\s+"[^"]*")?)\)$/i;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// Private links are strictly local paths, not arbitrary schemes or network
// shares. Keep this check at both the renderer and the actual activation sink.
function isLocalSource(source: string): boolean {
	if (!source || source !== source.trim() || /[\x00-\x1f\x7f-\x9f]/.test(source)) return false;
	if (/^[\\/]{2}/.test(source)) return false;
	if (!IS_WINDOWS && (WIN_DRIVE.test(source) || source.startsWith("~\\"))) return false;
	if (IS_WINDOWS && GIT_BASH_DRIVE.test(source)) source = source.slice(1);
	const path = source.replace(LINE_SUFFIX, "");
	if (!path || (URI_SCHEME.test(path) && !WIN_DRIVE.test(path))) return false;
	if (IS_WINDOWS && (/^[\\/]/.test(path) || path.replace(WIN_DRIVE, "").includes(":"))) return false;
	return true;
}

export function resolvePrivatePathTarget(source: string, cwd = process.cwd()): string | undefined {
	if (!isLocalSource(source)) return undefined;
	if (IS_WINDOWS && GIT_BASH_DRIVE.test(source)) source = source.slice(1);
	const target = resolve(cwd, resolveOpenTarget(source.replace(LINE_SUFFIX, "")));
	return /^[\\/]{2}/.test(target) ? undefined : target;
}

/** Use a native file target where possible, or a private link for lossless fullscreen copy. */
export function encodePathHref(source: string, mode: PathMarkdownMode): string | undefined {
	const target = resolvePrivatePathTarget(source);
	if (!target) return undefined;
	let nativeHref: string | undefined;
	// Do not silently turn a relative spelling into an absolute file link in regular mode.
	if (isCompletePath(source) || (IS_WINDOWS && GIT_BASH_DRIVE.test(source))) {
		try {
			nativeHref = pathToFileURL(target).href;
		} catch {
			// An unrepresentable file URL can still use the fullscreen local opener.
		}
	}
	let href = nativeHref;
	if (mode === "fullscreen" && decodePathHref(nativeHref) !== source) {
		// Keep file: whenever it round-trips. Only use a private URL to preserve a
		// spelling that file: cannot carry (relative paths, aliases, line suffixes).
		try {
			href = `${PATH_HREF_PREFIX}${encodeURIComponent(source)}`;
		} catch {
			return undefined;
		}
	}
	return href && href.length <= MAX_HREF_LENGTH ? href : undefined;
}

// Pi 1.11 owns explicit file links: its resolver uses the session cwd, checks
// existence and understands line numbers. Do not pre-encode them as file: or
// private URLs. Only repair a www destination missing its web scheme.
export function normalizeExplicitLinks(line: string): string {
	if (!line || !line.includes("](")) return line;
	const edits: Array<{ start: number; end: number; text: string }> = [];
	const segments = splitInline(line);
	let part = 0;
	for (const { start, end } of inlineLinkRanges(line)) {
		while (part < segments.length && segments[part]!.start + segments[part]!.raw.length <= start) part++;
		const segment = segments[part];
		if (segment?.kind !== "text" || end > segment.start + segment.raw.length) continue;
		const match = SIMPLE_WWW_LINK.exec(line.slice(start, end));
		if (!match) continue;
		const href = normalizeWebUrl(match[2]!.replace(/^<(.+)>$/, "$1"));
		if (href.length > MAX_HREF_LENGTH) continue;
		edits.push({ start, end, text: `[${match[1]}](${markdownDestination(href)}${match[3]})` });
	}
	return applyLineEdits(line, edits);
}

function transformLine(line: string, mode: PathMarkdownMode): string {
	if (!line || !/[\\/]|(?:mailto:|file:|www\.)/i.test(line)) return line;
	// Repair an existing www destination before adding our own Markdown. Do not
	// re-lex generated links or scan each inline segment as a new document.
	if (line.includes("](") && /www\./i.test(line)) line = normalizeExplicitLinks(line);
	let out = "";
	let cursor = 0;
	visitTokens(line, "all", (token, start, end) => {
		const replacement = replacementFor(token, mode);
		if (replacement === token.text) return;
		out += line.slice(cursor, start) + replacement;
		cursor = end;
	});
	return cursor ? out + line.slice(cursor) : line;
}

interface CodeFence {
	marker: string;
	quotes: number;
	indent: number;
}

// Scan block prefixes once, only in the Markdown transformer. In particular,
// editor token detection must never invoke a Markdown lexer or parse a document.
function blockPrefix(line: string, listIndent: number, fence?: CodeFence): { quotes: number; indent: number; body: string; list: boolean } {
	let cursor = 0;
	let quotes = 0;
	let indent = 0;
	let list = false;
	while (cursor < line.length) {
		const char = line[cursor];
		if (char === " " || char === "\t") {
			indent += char === " " ? 1 : 4 - indent % 4;
			cursor++;
		} else if ((fence && quotes >= fence.quotes) || (!list && indent >= listIndent + 4)) {
			break;
		} else if (char === ">") {
			quotes++;
			cursor++;
			if (line[cursor] === " " || line[cursor] === "\t") cursor++;
			indent = 0;
		} else {
			const marker = /^(?:[-+*]|\d{1,9}[.)])[ \t]/.exec(line.slice(cursor));
			if (!marker) break;
			list = true;
			cursor += marker[0].length;
			indent += marker[0].length;
		}
	}
	return { quotes, indent, body: line.slice(cursor), list };
}

/** Rewrite path and URL tokens. The live transformer always supplies its renderer mode. */
export function transformPathMarkdown(markdown: string, mode: PathMarkdownMode = "fullscreen"): string {
	if (!/[\\/]|(?:https?:|mailto:|file:|www\.)/i.test(markdown)) return markdown;
	// Keep the exact line endings. Fences and display math are opaque to both
	// passes, but indentation can also be part of a continued link destination.
	const parts = markdown.split(/(\r\n?|\n)/);
	const lines = parts.filter((_, index) => index % 2 === 0);
	const indented = new Set<number>();
	let fence: CodeFence | undefined;
	let listIndent = 0;
	let mathDelimiter = "";
	const prose = lines.map((line, row) => {
		if (mathDelimiter) {
			const closing = line.trimEnd().length - mathDelimiter.length;
			if (closing >= 0 && line.startsWith(mathDelimiter, closing) && !isEscaped(line, closing)) mathDelimiter = "";
			return "";
		}
		// A quote or list can end an unclosed fence implicitly. Check the
		// container boundary before considering a closing fence on this line.
		let prefix = blockPrefix(line, listIndent, fence);
		if (fence) {
			if (!line.trim() || (prefix.quotes >= fence.quotes && prefix.indent >= fence.indent)) {
				const closing = /^(`{3,}|~{3,})[ \t\r]*$/.exec(prefix.body)?.[1];
				if (prefix.quotes === fence.quotes && !prefix.list && prefix.indent <= fence.indent + 3 &&
					closing?.[0] === fence.marker[0] && closing.length >= fence.marker.length) fence = undefined;
				return "";
			}
			fence = undefined;
			prefix = blockPrefix(line, listIndent);
		}
		if (prefix.list) listIndent = prefix.indent;
		else if (line.trim() && prefix.indent < listIndent) listIndent = 0;
		if (prefix.indent >= listIndent + 4) {
			indented.add(row);
			return line;
		}
		const opening = /^(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(prefix.body)?.[1];
		if (opening) {
			fence = { marker: opening, quotes: prefix.quotes, indent: listIndent };
			return "";
		}
		// On the same line, display delimiters can instead enclose inline math.
		const display = /^( {0,3})(\$\$|\\\[)/.exec(line);
		if (display) {
			const delimiter = display[2] === "$$" ? "$$" : "\\]";
			if (findMathClose(line, delimiter, display[0].length) < 0) {
				mathDelimiter = delimiter;
				return "";
			}
		}
		return line;
	});

	const protectedRows = markdownSpans(prose);
	for (const [row, line] of prose.entries()) {
		if (!line || indented.has(row)) continue;
		// Preserve only the confirmed interval, not the entire first/last line.
		let result = "";
		let cursor = 0;
		for (const { start, end } of protectedRows.get(row) ?? []) {
			result += transformLine(line.slice(cursor, start), mode) + line.slice(start, end);
			cursor = end;
		}
		parts[row * 2] = result + transformLine(line.slice(cursor), mode);
	}
	return parts.join("");
}

export interface LinkRun {
	id: number;
	href: string;
}

// Pi carries the OSC 8 id across visual wraps without changing the click URL.
export function identifyLink(sequence: string, id: string): string {
	return sequence.replace("\x1b]8;;", "\x1b]8;id=mpep-" + id + ";");
}

/** Tag only this inline scope's links. A nested render already owns its tags,
 * even for a canonical file URL with no spelling to restore. Otherwise an outer
 * link resolving to that URL could accidentally supply the inner one's name.
 */
export function tagLinkRuns(value: string, runs: Map<string, LinkRun[]>): string {
	return value.replace(OSC8, (sequence, params: string, url: string) => {
		if (params || !url) return sequence;
		const run = runs.get(url)?.shift();
		if (!run) return sequence;
		const spelling = /^file:/i.test(url) && run.href !== url && run.href.length <= MAX_HREF_LENGTH
			? "." + Buffer.from(run.href).toString("base64url")
			: "";
		return identifyLink(sequence, "link-" + run.id + spelling);
	});
}

interface CopyTarget {
	run?: string;
	copy: string;
	display: string;
}

export function copyTarget(params: string, href: string): CopyTarget | undefined {
	const path = decodePathHref(href);
	if (path && href.startsWith(PATH_HREF_PREFIX)) return { copy: path, display: path };
	if (path) {
		const id = /^id=mpep-link-\d+\.([A-Za-z0-9_-]+)$/.exec(params);
		if (id) {
			const raw = Buffer.from(id[1]!, "base64url").toString("utf8");
			if (raw && !/[\x00-\x1f\x7f-\x9f]/.test(raw)) return { copy: raw, display: raw };
		}
		return { copy: path, display: href };
	}
	return isWebHref(href) ? { copy: href, display: href } : undefined;
}

// Match only an entire target printed by Pi. A terminal fold can replace a
// space or split a word, with arbitrary padding on either side of the newline.
export function printedTargetLength(text: string, display: string): number {
	const exact = " (" + display + ")";
	if (text.startsWith(exact)) return exact.length;
	const open = /^[ \t\n]+\(/.exec(text);
	if (!open || !text.includes("\n")) return 0;
	let pos = open[0].length;
	for (const char of display + ")") {
		if (text[pos] === " " || text[pos] === "\n") {
			const fold = /^[ \t]*\n[ \t]*/.exec(text.slice(pos));
			if (fold) {
				pos += fold[0].length;
				if (char === " ") continue;
			}
		}
		if (!text.startsWith(char, pos)) return 0;
		pos += char.length;
	}
	return pos;
}

/** Keep a selected label plus Pi's printed target as visible text. A label
 * selected on its own still expands, even when the selected slice has no
 * closing OSC. Do not deduplicate equal addresses in independent links.
 */
export function expandPathLinks(ansi: string, strip: (value: string) => string): string {
	if (!ansi.includes("\x1b]8;")) return strip(ansi);
	const chunks: { text: string; target?: CopyTarget }[] = [];
	const append = (text: string, target?: CopyTarget) => {
		if (!text) return;
		const last = chunks.at(-1);
		if (last && !target && !last.target) {
			last.text += text;
			return;
		}
		// An equal URL is not evidence of a soft wrap: two independent hard
		// rows (including untagged native links) must both reach the clipboard.
		const prior = chunks.at(-2);
		if (target?.run && last && !last.target && /^[ \t]*\n[ \t]*$/.test(last.text) &&
			prior?.target?.run === target.run && prior.target.copy === target.copy) {
			prior.text += text;
			chunks.pop();
			return;
		}
		chunks.push({ text, target });
	};
	let active: CopyTarget | undefined;
	let last = 0;
	for (const match of ansi.matchAll(OSC8)) {
		const text = strip(ansi.slice(last, match.index));
		append(text, active);
		active = match[2] ? copyTarget(match[1]!, match[2]) : undefined;
		if (active && match[1]!.startsWith("id=mpep-")) active.run = match[1];
		last = match.index + match[0].length;
	}
	append(strip(ansi.slice(last)), active);
	return chunks.map(({ text, target }, index) => {
		if (!target || !text) return text;
		const following = chunks[index + 1];
		if (following && !following.target) {
			const length = printedTargetLength(following.text, target.display);
			if (length) {
				following.text = following.text.slice(length);
				return text + " (" + target.display + ")";
			}
		}
		return target.copy;
	}).join("");
}
