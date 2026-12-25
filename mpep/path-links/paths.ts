// Path / URL detection, markdown rewriting, and OSC 8 copy expansion.
// Tokens are split on whitespace and backticks.
// Let Pi tokenize expanded URLs, including Unicode and CJK punctuation.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PATH_HREF_PREFIX = "mpep-path:";

const IS_WINDOWS = process.platform === "win32";
// Pi's OSC 8 renderer does not link destinations longer than this.
const MAX_HREF_LENGTH = 8192;

const INLINE_MARKER = /`+|\$\$|\\(?:\(|\[)|\$/g;
const PENDING_MATH = /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/;
const MD_LINK = /!?\[(?:[^\[\]\\]|\\.)*\]\((?:<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
const ANGLE_AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*>/g;
const OSC8 = /\x1b\]8;([^;]*);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const DATE_TOKEN = /^\d{1,4}(\/\d{1,2}){1,2}$/;

export type CollapseMode = "all" | "absolute-images";
export type PathMarkdownMode = "regular" | "fullscreen";

export interface CollapsibleToken {
	start: number;
	end: number;
	text: string;
	kind: "file" | "url";
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tif|tiff)$/i;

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

export function isCompletePath(path: string): boolean {
	return (
		/^[A-Za-z]:[\\/]/.test(path) ||
		path.startsWith("\\\\") ||
		path.startsWith("~/") ||
		path.startsWith("~\\") ||
		// Unix-root paths are complete only on POSIX. On Windows `/d/...` is a
		// Git Bash spelling: pathToFileURL would resolve it against the current
		// drive (`D:\d\...`), inventing a path that does not exist.
		(!IS_WINDOWS && path.startsWith("/") && !path.startsWith("//"))
	);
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

export function toMarkdownLink(path: string, mode: PathMarkdownMode = "fullscreen"): string {
	const href = encodePathHref(path, mode);
	if (!href) return path;
	const name = displayName(path).replace(/[\[\]]/g, "");
	return `[${name || path}](${markdownDestination(href)})`;
}

export function toWebMarkdownLink(url: string): string {
	const href = normalizeWebUrl(url);
	if (href.length > MAX_HREF_LENGTH || /[<>\x00-\x1f\x7f]/.test(href)) return url;
	const name = displayNameForUrl(href).replace(/[\[\]]/g, "");
	return `[${name || href}](<${href}>)`;
}

function allMatches(text: string, regex: RegExp): RegExpMatchArray[] {
	return [...text.matchAll(new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`))];
}

function overlaps(start: number, end: number, ranges: Array<{ start: number; end: number }>): boolean {
	return ranges.some((range) => start < range.end && end > range.start);
}

function existingLinkRanges(line: string): Array<{ start: number; end: number }> {
	return [...allMatches(line, MD_LINK), ...allMatches(line, ANGLE_AUTOLINK)].map((match) => ({
		start: match.index ?? 0,
		end: (match.index ?? 0) + match[0].length,
	}));
}

function isDelimiter(char: string | undefined): boolean {
	return char === undefined || isNeighborDelimiter(char);
}

/** Space or backtick. Line edges are not delimiters unless `allowEdge` is set. */
function isNeighborDelimiter(char: string | undefined): boolean {
	return char !== undefined && (/\s/.test(char) || char === "`");
}

function isTokenBoundary(char: string | undefined, allowEdge: boolean): boolean {
	return isNeighborDelimiter(char) || (allowEdge && char === undefined);
}

function lastPathSegment(token: string): string {
	const trimmed = token.replace(/[\\/]+$/, "");
	return trimmed.split(/[\\/]/).at(-1) ?? "";
}

/** Drive / UNC / home, or a unix root path with at least two separators, ending in an image extension. */
export function isAbsoluteImagePath(token: string): boolean {
	if (!isCompletePath(token)) return false;
	if (!IMAGE_EXT.test(lastPathSegment(token))) return false;
	// `/logo.png` is technically absolute; two separators are required so line-edge
	// chips stay filesystem paths (`/tmp/x.png`) instead of root-relative names.
	if (token.startsWith("/") && !token.startsWith("//")) return pathSeparatorCount(token) >= 2;
	return true;
}

/** `/` and `\\` both count; a token needs at least two before it is collapsed. */
function pathSeparatorCount(token: string): number {
	return (token.match(/[\\/]/g) ?? []).length;
}

/**
 * English-only collapse rule, judged on the literal token text only:
 * every character must be printable ASCII (A-Z, a-z, digits, English
 * symbols). Any CJK ideograph or full-width punctuation (，、（）～「」 etc.)
 * — as well as any non-Latin script — keeps the token expanded as plain
 * text. Decoded content is irrelevant: a percent-encoded URL stays
 * collapsible even if its short label renders as CJK.
 */
/** Printable ASCII: A-Z, a-z, digits, English symbols, spaces. */
function isPrintableAscii(char: string): boolean {
	const code = char.charCodeAt(0);
	return code >= 0x20 && code <= 0x7e;
}

function isEnglishText(text: string): boolean {
	for (const char of text) {
		if (!isPrintableAscii(char)) return false;
	}
	return true;
}

export function looksLikePathToken(token: string): boolean {
	if (token.length < 3) return false;
	// Hard gate before anything else: mixed chains like `项目/src/文件` no
	// longer collapse, even though they carry English letters.
	if (!isEnglishText(token)) return false;
	if (DATE_TOKEN.test(token)) return false;
	if (/^(?:https?:|mailto:|file:|ftp:)/i.test(token) || /^www\./i.test(token)) return true;
	const shaped =
		/^[A-Za-z]:[\\/]/.test(token) ||
		token.startsWith("\\\\") ||
		token.startsWith("~/") ||
		token.startsWith("~\\") ||
		/[\\/]/.test(token);
	if (!shaped) return false;
	// One `/` or `\` is not a path: `/reload`, `foo/bar.ts`, `C:\a` stay plain text.
	if (pathSeparatorCount(token) < 2) return false;
	return true;
}

function tokenKind(token: string): "file" | "url" {
	return /^(?:https?:|mailto:|file:|ftp:)/i.test(token) || /^www\./i.test(token) ? "url" : "file";
}

function displayForToken(token: CollapsibleToken): string {
	const name = token.kind === "url" ? displayNameForUrl(token.text) : displayName(token.text);
	return name.replace(/[\[\]]/g, "") || token.text;
}

export function findCollapsibleTokens(
	line: string,
	mode: CollapseMode = "all",
	allowEdges?: boolean,
): CollapsibleToken[] {
	if (!line) return [];
	// Codespan inners pass true so a lone path inside backticks still matches.
	// Absolute image paths also treat line edges as delimiters: Pi trims submitted
	// editor text, so a leading space added only to chip a clipboard image is gone
	// in the transcript. Other paths still need a real space or backtick on both sides.
	const edges = allowEdges === true;
	const blocked = existingLinkRanges(line);
	for (const segment of splitInline(line)) {
		if (segment.kind === "math") blocked.push({ start: segment.start, end: segment.start + segment.raw.length });
	}
	const tokens: CollapsibleToken[] = [];
	let index = 0;
	while (index < line.length) {
		const char = line[index] ?? "";
		if (isDelimiter(char)) {
			index++;
			continue;
		}
		let end = index;
		while (end < line.length && !isDelimiter(line[end])) end++;
		const text = line.slice(index, end);
		const kind = tokenKind(text);
		const token = { start: index, end, text, kind };
		const image = kind === "file" && isAbsoluteImagePath(text);
		const display = displayForToken(token);
		// Literal-only rule: the gate is the token text, never the decoded display
		// name. Percent-encoded URLs are ASCII on their face, so they still
		// collapse even though the short label renders as CJK. `all` mode already
		// enforces this inside looksLikePathToken; image chips need it explicitly.
		const allowed =
			mode === "absolute-images" ? image && isEnglishText(text) : looksLikePathToken(text);
		const bounded =
			edges || (isTokenBoundary(line[index - 1], image) && isTokenBoundary(line[end], image));
		if (allowed && bounded && display !== text && !overlaps(index, end, blocked)) {
			tokens.push(token);
		}
		index = end;
	}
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
	if (token.kind === "url") return /^ftp:/i.test(token.text) ? token.text : toWebMarkdownLink(token.text);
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

/** Scan in source order so neither backticks inside math nor math inside code can steal a span. */
function splitInline(line: string): InlineSegment[] {
	const segments: InlineSegment[] = [];
	const markers = new RegExp(INLINE_MARKER, "g");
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

/** Explicit markdown links, capturing image bang, label, destination, title. */
const EXPLICIT_LINK = /(!?)\[((?:[^\[\]\\]|\\.)*)\]\((<[^>]+>|[^)\s]+)((?:\s+"[^"]*")?)\)/g;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;
const GIT_BASH_DRIVE = /^\/[A-Za-z]:[\\/]/;
const LINE_SUFFIX = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;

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
	for (const segment of splitInline(line)) {
		if (segment.kind !== "text") continue;
		for (const match of segment.raw.matchAll(EXPLICIT_LINK)) {
			const start = segment.start + (match.index ?? 0);
			if (match[1] === "!" || isEscaped(line, start)) continue;
			const raw = match[3]!.replace(/^<(.+)>$/, "$1");
			if (!/^www\./i.test(raw)) continue;
			const href = normalizeWebUrl(raw);
			if (href.length > MAX_HREF_LENGTH) continue;
			const dest = markdownDestination(href);
			edits.push({
				start,
				end: start + match[0].length,
				text: `[${match[2] ?? ""}](${dest}${match[4] ?? ""})`,
			});
		}
	}
	return applyLineEdits(line, edits);
}

function transformLine(line: string, mode: PathMarkdownMode): string {
	if (!line) return line;
	const links = existingLinkRanges(line);
	let out = "";
	for (const segment of splitInline(line)) {
		if (segment.kind === "math" || (segment.kind === "code" && overlaps(segment.start, segment.start + segment.raw.length, links))) {
			out += segment.raw;
			continue;
		}
		if (segment.kind === "code") {
			const fence = /^(`+)([\s\S]*)\1$/.exec(segment.raw);
			const inner = fence?.[2] ?? "";
			const innerTokens = findCollapsibleTokens(inner, "all", true);
			const token = innerTokens[0];
			const replacement =
				innerTokens.length === 1 && token.start === 0 && token.end === inner.length
					? replacementFor(token, mode)
					: inner;
			out += replacement === inner ? segment.raw : replacement;
			continue;
		}
		const tokens = findCollapsibleTokens(segment.raw);
		if (tokens.length === 0) {
			out += segment.raw;
			continue;
		}
		let cursor = 0;
		for (const token of tokens) {
			if (overlaps(segment.start + token.start, segment.start + token.end, links)) continue;
			out += segment.raw.slice(cursor, token.start);
			out += replacementFor(token, mode);
			cursor = token.end;
		}
		out += segment.raw.slice(cursor);
	}
	return out;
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
	let fence: CodeFence | undefined;
	let listIndent = 0;
	let mathDelimiter = "";
	return markdown.split("\n").map((line) => {
		if (mathDelimiter) {
			const closing = line.trimEnd().length - mathDelimiter.length;
			if (closing >= 0 && line.startsWith(mathDelimiter, closing) && !isEscaped(line, closing)) mathDelimiter = "";
			return line;
		}
		// A quote or list can end an unclosed fence implicitly. Check the
		// container boundary before considering a closing fence on this line.
		let prefix = blockPrefix(line, listIndent, fence);
		if (fence) {
			if (!line.trim() || (prefix.quotes >= fence.quotes && prefix.indent >= fence.indent)) {
				const closing = /^(`{3,}|~{3,})[ \t\r]*$/.exec(prefix.body)?.[1];
				if (prefix.quotes === fence.quotes && !prefix.list && prefix.indent <= fence.indent + 3 &&
					closing?.[0] === fence.marker[0] && closing.length >= fence.marker.length) fence = undefined;
				return line;
			}
			fence = undefined;
			prefix = blockPrefix(line, listIndent);
		}
		if (prefix.list) listIndent = prefix.indent;
		else if (line.trim() && prefix.indent < listIndent) listIndent = 0;
		if (prefix.indent >= listIndent + 4) return line;
		const opening = /^(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(prefix.body)?.[1];
		if (opening) {
			fence = { marker: opening, quotes: prefix.quotes, indent: listIndent };
			return line;
		}
		// On the same line, display delimiters can instead enclose inline math.
		const display = /^( {0,3})(\$\$|\\\[)/.exec(line);
		if (display) {
			const delimiter = display[2] === "$$" ? "$$" : "\\]";
			if (findMathClose(line, delimiter, display[0].length) < 0) {
				mathDelimiter = delimiter;
				return line;
			}
		}
		return normalizeExplicitLinks(transformLine(line, mode));
	}).join("\n");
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

function copyTarget(params: string, href: string): CopyTarget | undefined {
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
function printedTargetLength(text: string, display: string): number {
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
