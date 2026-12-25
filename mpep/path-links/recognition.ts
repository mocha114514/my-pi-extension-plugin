// Lexical recognition only. Never resolve a path, probe the filesystem, or
// infer the working directory here. All offsets refer to the original UTF-16 text.
export type CollapseMode = "all" | "absolute-images";

export interface CollapsibleToken {
	start: number;
	end: number;
	text: string;
	kind: "file" | "url";
}

export const LINE_SUFFIX = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;
export const WIN_DRIVE = /^[A-Za-z]:[\\/]/;
export const GIT_BASH_DRIVE = /^\/[A-Za-z]:[\\/]/;
const WINDOWS = process.platform === "win32";
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tif|tiff)$/i;
const SEPARATOR = /[\\/]/;
const RELATIVE_PREFIX = /^\.{1,2}[\\/]/;
const URL_PREFIX = /^(?:https?:\/\/|ftp:\/\/|file:|mailto:|www\.)/i;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

export function isCompletePath(path: string): boolean {
	return WIN_DRIVE.test(path) || path.startsWith("\\\\") || /^~[\\/]/.test(path) ||
		(!WINDOWS && path.startsWith("/") && !path.startsWith("//"));
}

export function isAbsoluteImagePath(token: string): boolean {
	if (!isCompletePath(token) || !IMAGE_EXT.test(token)) return false;
	// Keep the editor's existing distinction between /logo.png and /tmp/logo.png.
	return !token.startsWith("/") || token.indexOf("/", 1) >= 0;
}

function absolute(path: string): boolean {
	return isCompletePath(path) || (WINDOWS && GIT_BASH_DRIVE.test(path));
}

function hasPrefix(path: string): boolean {
	return absolute(path) || RELATIVE_PREFIX.test(path);
}

function leaf(path: string): string {
	return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

// A filename, not the number of directories, is evidence for a bare relative
// path. Numeric fractions and versions alone do not supply a file extension.
function hasFileName(path: string): boolean {
	const name = leaf(path);
	const dot = name.lastIndexOf(".");
	if (dot < 0) return false;
	const extension = name.slice(dot + 1);
	return /^[a-z0-9_-]+$/i.test(extension) && /[a-z]/i.test(extension);
}

function webAddress(text: string): boolean {
	if (/\s|[<>"`]/.test(text)) return false;
	try {
		const url = new URL(/^www\./i.test(text) ? `https://${text}` : text);
		if (url.protocol === "mailto:") return url.pathname.includes("@");
		if (url.protocol === "file:") return url.pathname.length > 1;
		return !!url.hostname;
	} catch {
		return false;
	}
}

type Context = "bare" | "quote" | "code" | "line";

function localPath(text: string, context: Context): boolean {
	const path = text.replace(LINE_SUFFIX, "");
	if (!SEPARATOR.test(path) || /[\\/]{2}/.test(path)) return false;
	if (WINDOWS && /^[\\/]/.test(path) && !GIT_BASH_DRIVE.test(path)) return false;
	if (!WINDOWS && (WIN_DRIVE.test(path) || path.startsWith("~\\"))) return false;

	// A colon outside a leading drive or the parsed position suffix can mark
	// an unknown scheme, another path, or a drive embedded in prose.
	const body = path.replace(/^\/?[A-Za-z]:[\\/]/, "");
	if (!body || /[:<>|"?*`]/.test(body) || /^[-+$@=]/.test(path)) return false;
	if (/^[\d.]+(?:[\\/][\d.]+)+$/.test(path)) return false;
	if (context !== "quote" && (/[=+&^]/.test(path) || /\s-/.test(path))) return false;

	const file = hasFileName(path);
	// Do not interpret `/reload` or `cat ./src/a.ts` as a quoted directory.
	if (/^[\\/][^\\/]*$/.test(path) && !file) return false;
	if (context === "code" || context === "quote") {
		if (/\s(?:\.{1,2}|~)?[\\/]/.test(path)) return false;
		if (context === "code" && path.includes(" ")) {
			const first = path.split(" ", 1)[0]!;
			if (!SEPARATOR.test(first) || hasFileName(first)) return false;
		}
	}
	if (context === "line") return absolute(path) && file;
	if (context === "bare") {
		// Reject the whole ambiguous word rather than slicing off prose after
		// an extension, or falling back to an explicit directory match.
		if (!file && /\.[a-z0-9]+\p{Script=Han}/iu.test(leaf(path))) return false;
		if (path.includes("#") || /[^\\/.]\.[\\/]/.test(path)) return false;
	}
	return file || hasPrefix(path) || context === "code";
}

/** Classify an exact span. Only a complete codespan can opt a weak directory chain in. */
export function classifyToken(text: string, mode: CollapseMode, context: Context): CollapsibleToken["kind"] | undefined {
	if (!text || CONTROL.test(text) || text !== text.trim()) return;
	if (URL_PREFIX.test(text)) {
		if (mode === "all" && webAddress(text)) return "url";
		return;
	}
	if (mode === "absolute-images" && !isAbsoluteImagePath(text)) return;
	if (localPath(text, context)) return "file";
}

export function looksLikePathToken(token: string): boolean {
	return !!classifyToken(token, "all", token.includes(" ") ? "line" : "bare");
}

const QUOTES = new Map([
	['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"],
]);
const PUNCTUATION = /[，。！？、；：…“”‘’「」『』（）【】《》〈〉［］｛｝<>"'`]/;
const FILE_BOUNDARY = /[,;!?()[\]{}]/;
const TRAILING = /[.,;!?:]/;

/** Spaces are data only in a delimited span or in a standalone, rooted file.
 * In particular two paths on the same line must not become one target.
 */
function standaloneFile(line: string, mode: CollapseMode): CollapsibleToken | undefined {
	const text = line.trim();
	if (!absolute(text) || !text.includes(" ") || PUNCTUATION.test(text) || /[,;!?'`]/.test(text)) return;
	if (classifyToken(text, mode, "line") !== "file") return;
	const words = text.split(/ +/);
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (i > 0 && (hasPrefix(word) || URL_PREFIX.test(word))) return;
		if (i + 1 < words.length && hasFileName(word.replace(LINE_SUFFIX, ""))) return;
	}
	const start = line.indexOf(text);
	return { start, end: start + text.length, text, kind: "file" };
}

/** Keep balanced parentheses within a filename or URL, but not the closing
 * punctuation of a surrounding sentence. Query strings have their own rules.
 */
function wordEnd(line: string, start: number): number {
	const url = URL_PREFIX.test(line.slice(start, start + 10));
	let parentheses = 0;
	let brackets = 0;
	let inPath = false;
	let index = start;
	while (index < line.length) {
		const char = line[index]!;
		if (/\s/.test(char) || PUNCTUATION.test(char)) break;
		if (SEPARATOR.test(char)) inPath = true;
		if (!url && !inPath && (char === "(" || char === "[")) break;
		if (char === "(") parentheses++;
		else if (char === ")") {
			if (!parentheses) break;
			parentheses--;
		} else if (char === "[") brackets++;
		else if (char === "]") {
			if (!brackets) break;
			brackets--;
		} else if (char === "}" || char === "{") break;
		else if (!url && FILE_BOUNDARY.test(char)) break;
		else if (!url && !inPath && char === ":" && /\p{Script=Han}/u.test(line[index - 1]!)) break;
		index++;
	}
	return index;
}

/** Scan one plain-text span. Quotes and punctuation delimit independent phrases.
 * A possible second half of an unquoted path cancels the first half: never turn
 * `C:\My Project\a.png` into two unrelated links. The checkpoint is local to
 * the current phrase, so another root or a URL can always start a fresh target.
 */
export function scanText(line: string, mode: CollapseMode, wholeLine: boolean): CollapsibleToken[] {
	const standalone = wholeLine ? standaloneFile(line, mode) : undefined;
	if (standalone) return [standalone];

	const tokens: CollapsibleToken[] = [];
	let pending: number | undefined;
	let quotedProseEnd = -1;
	let index = 0;
	while (index < line.length) {
		const char = line[index]!;
		if (/\s/.test(char)) {
			index++;
			continue;
		}
		const close = QUOTES.get(char);
		if (close && index > quotedProseEnd) {
			pending = undefined;
			const start = index + 1;
			// An apostrophe in prose isn't an opening quote.
			if (char === "'" && index && /[a-z]/i.test(line[index - 1]!)) {
				index++;
				continue;
			}
			const end = line.indexOf(close, start);
			if (end < 0) break;
			const text = line.slice(start, end);
			// A quoted sentence can itself contain an explicitly delimited path.
			// Scan its body once, without looking for nested quote terminators.
			if (!hasPrefix(text) && /[：。！？；]/.test(text)) {
				quotedProseEnd = end;
				index = start;
				continue;
			}
			if (line[index - 1] !== "=") {
				const kind = classifyToken(text, mode, "quote");
				if (kind) tokens.push({ start, end, text, kind });
			}
			index = end + 1;
			continue;
		}
		if (PUNCTUATION.test(char) || FILE_BOUNDARY.test(char) || char === ":") {
			pending = undefined;
			index++;
			continue;
		}

		const start = index;
		index = wordEnd(line, start);
		let end = index;
		while (end > start && TRAILING.test(line[end - 1]!)) end--;
		const text = line.slice(start, end);
		const url = URL_PREFIX.test(text);
		const path = !url && SEPARATOR.test(text);
		const rooted = path && hasPrefix(text);
		if (rooted || url) pending = undefined;
		if (pending !== undefined || rooted) {
			const file = hasFileName(text.replace(LINE_SUFFIX, ""));
			if (pending !== undefined && (path || file)) {
				tokens.length = pending;
				if (file || end !== index) pending = undefined;
				continue;
			}
			if (rooted && !file && !/[\\/]$/.test(text)) pending = tokens.length;
		}
		if (url || path) {
			const kind = classifyToken(text, mode, "bare");
			if (kind) tokens.push({ start, end, text, kind });
		}
		if (end !== index) pending = undefined;
	}
	return tokens;
}
