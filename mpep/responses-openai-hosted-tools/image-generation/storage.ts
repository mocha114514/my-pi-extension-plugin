import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getCacheDir } from "../../shared/paths.ts";

const launchCwd = process.cwd();

/** Like christina-mode, use the real parent until Pi flushes the first session entry. */
function canonicalFile(file: string): string {
    const path = resolve(file);
    let canonical = path;
    try {
        canonical = realpathSync.native(path);
    } catch {
        try {
            canonical = join(realpathSync.native(dirname(path)), basename(path));
        } catch {
            // The session directory may not exist yet either.
        }
    }
    // Windows can opt into case-sensitive directories. Fold only the drive letter.
    return process.platform === "win32" ? canonical.replace(/^[A-Z]:/, drive => drive.toLowerCase()) : canonical;
}

function sessionKey(id: string, file: string | undefined, token: string | undefined): string {
    // Neither a custom session ID nor a provider-supplied identifier is a safe
    // path component. A bounded digest also avoids Windows device names.
    const identity = file ? canonicalFile(file) : token;
    const digest = createHash("sha256").update(JSON.stringify([id, identity])).digest("hex");
    return `${file ? "session" : "ephemeral"}-${digest.slice(0, 32)}`;
}

async function imageDirectory(cache: string, key: string): Promise<string> {
    let directory = cache;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Check each component *before* entering it. A recursive mkdir on the
    // entire destination would already have followed a redirected session.
    for (const next of ["responses-openai-hosted-tools", "sessions", key, "images"]) {
        if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid image directory");
        directory = join(directory, next);
        try {
            await mkdir(directory, { mode: 0o700 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
    }
    if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid image directory");
    return directory;
}

const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");
const vectorElements = new Set([
    "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "defs", "use", "symbol",
    "clipPath", "mask", "pattern", "marker", "linearGradient", "radialGradient", "stop", "title", "desc",
    "text", "tspan", "textPath", "style", "filter",
]);

/**
 * The API returns static UTF-8 SVG, not arbitrary XML documents. Keep only
 * vector markup: a clickable local file must not become a script, an external
 * resource loader, or an embedded raster. Reject rather than rewrite bytes.
 */
function staticSvg(bytes: Buffer): boolean {
    if (!isUtf8(bytes)) return false;
    const xml = bytes.toString("utf8").trim().replace(
        /^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']utf-8["'])?(?:\s+standalone=["'](?:yes|no)["'])?\s*\?>\s*/i, "",
    );
    const markup = xml.replace(/<!--[^]*?-->/g, "").trim();
    if (!/^<svg(?=[\s/>])/.test(markup) || !/(?:<\/svg>|^<svg[^<>]*\/>)$/.test(markup)) return false;
    // Only local fragment references are safe. Exclude entity and CSS escapes,
    // processing instructions, event handlers and resource-bearing elements.
    if (/[\\@\0]|&#|\/\*|\bon[\w-]+\s*=|\bbase\s*=/i.test(markup)) return false;
    if (/\b(?:href|src)\s*=\s*["'](?!#)|url\((?!\s*["']?#[\w.-]+["']?\s*\))/i.test(markup)) return false;
    if (/\b(?:image-set|image|src)\s*\(/i.test(markup)) return false;
    for (const [, tag] of markup.matchAll(/<\/?([^\s/>]*)/g)) {
        if (!vectorElements.has(tag) && !/^fe[A-Za-z]+$/.test(tag)) return false;
    }
    return true;
}

/** Check container boundaries, not advisory format fields. Never render or re-encode pixels. */
function format(bytes: Buffer): "png" | "jpeg" | "webp" | "gif" | "svg" | undefined {
    if (bytes.length >= 45 && bytes.subarray(0, pngHeader.length).equals(pngHeader) &&
        bytes.subarray(-pngEnd.length).equals(pngEnd)) return "png";
    if (bytes.length >= 5 && bytes.readUIntBE(0, 3) === 0xffd8ff &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return "jpeg";
    if (bytes.length > 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
        bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP" &&
        ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16))) return "webp";
    if (bytes.length >= 14 && ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6)) &&
        bytes.at(-1) === 0x3b) return "gif";
    if (staticSvg(bytes)) return "svg";
}

/** Bind the cache and session before the first await. No directories for failed/invalid results. */
export function createImageStore(id: string, file: string | undefined, token: string | undefined) {
    const cache = resolve(launchCwd, getCacheDir());
    const key = sessionKey(id, file, token);
    let directory: Promise<string> | undefined;

    return async (result: string, current: () => boolean): Promise<string | undefined> => {
        // Buffer.from alone accepts malformed input, including trailing junk.
        if (result.length % 4 !== 0) return;
        const bytes = Buffer.from(result, "base64");
        const extension = format(bytes);
        if (!extension || bytes.toString("base64") !== result) return;

        directory ??= imageDirectory(cache, key);
        const folder = await directory;
        if (!current()) return;
        const path = join(folder, `${randomUUID()}.${extension}`);
        // Exclusive creation is the no-clobber guarantee, not UUID uniqueness.
        // Never clean up on open failure: an existing file is not ours.
        const handle = await open(path, "wx", 0o600);
        let complete = false;
        try {
            try {
                if (!current()) return;
                await handle.writeFile(bytes);
            } finally {
                await handle.close();
            }
            complete = current();
            return complete ? path : undefined;
        } finally {
            // Only roll back our own unpublished file on a failed or cancelled write.
            if (!complete) await unlink(path).catch(() => {});
        }
    };
}
