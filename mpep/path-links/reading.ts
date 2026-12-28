import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { openLocalPath } from "../shared/open-local-path.ts";
import { readingProvider, registerReadingProvider, type ReadingBlock, type ReadingTarget } from "../shared/reading/targets.ts";
import { copyTarget, decodePathHref, MAX_HREF_LENGTH, PATH_HREF_PREFIX, resolvePrivatePathTarget } from "./paths.ts";
import { readOccurrences, type Occurrence } from "./reading-rows.ts";
import { classifyToken, LINE_SUFFIX } from "./recognition.ts";

interface ReadingOptions {
	cwd(): string;
	open?: typeof openLocalPath;
}

interface Destination {
	detail: string;
	address: string;
}

const UNSAFE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function destination(item: Occurrence, cwd: string, fullscreen: boolean): Destination | undefined {
	const { value, kind } = item;
	if (!value || value.length > MAX_HREF_LENGTH || UNSAFE.test(value)) return;
	const privateLink = value.startsWith(PATH_HREF_PREFIX);
	if (kind === "file" || privateLink) {
		// A private address is meaningful only on a real fullscreen link.
		if (privateLink && (kind !== "link" || !fullscreen)) return;
		const source = privateLink ? decodePathHref(value) : value;
		if (!source || UNSAFE.test(source)) return;
		const file = resolvePrivatePathTarget(source, cwd);
		if (!file || UNSAFE.test(file) || !existsSync(file)) return;
		const detail = file + (source.match(LINE_SUFFIX)?.[0] ?? "");
		// A fullscreen renderer without an opener may still inspect a path;
		// never bypass that renderer by launching its plain text ourselves.
		const address = privateLink ? value : fullscreen ? pathToFileURL(file).href : file;
		return { detail, address };
	}
	if (/^file:\//i.test(value)) {
		const file = decodePathHref(value);
		if (!file || UNSAFE.test(file) || /^[\\/]{2}/.test(file) || !existsSync(file)) return;
		// Pi resolves a named file link before painting it. Its OSC destination
		// is authoritative; the copy spelling can only supply a matching position.
		const spelling = copyTarget(item.params ?? "", value)?.display;
		const suffix = spelling?.match(LINE_SUFFIX)?.[0];
		const position = suffix && resolvePrivatePathTarget(spelling!, cwd) === file ? suffix : "";
		return { detail: /[?#]/.test(value) ? value : file + position, address: value };
	}
	// Match Pi's activatable scheme list, not the wider set the hover/copy
	// helpers can describe. A URL must pass the existing whole-token check.
	if (/^(?:https?:\/\/|mailto:)/i.test(value) && classifyToken(value, "all", "bare") === "url") {
		return { detail: value, address: value };
	}
}

interface Projection {
	readonly lines: readonly string[];
	readonly items: readonly { item: Occurrence; id: string }[];
	unchanged(): boolean;
}

function project(lines: readonly string[]): Projection {
	const snapshot = lines.slice();
	const counts = new Map<string, number>();
	const runs = readOccurrences(snapshot).map(item => {
		// A tagged token owns its identity across wraps. Native links and
		// plain tokens have only their exact visible spelling and destination.
		// Pi can drop a space at a soft break in a multi-word title.
		const label = item.params?.startsWith("id=mpep-link-") ? item.label.replace(/\s+/g, "") : item.label;
		const key = JSON.stringify([item.kind, item.params, item.value, label]);
		const occurrence = (counts.get(key) ?? 0) + 1;
		counts.set(key, occurrence);
		return { item, key, occurrence };
	});
	return {
		lines,
		// Cached Markdown blocks can repeat even a tagged run. Never inherit
		// a pending confirmation after one of several identical copies vanishes.
		items: runs.map(({ item, key, occurrence }) => ({ item, id: `${key}:${counts.get(key)}:${occurrence}` })),
		unchanged: () => lines.length === snapshot.length && snapshot.every((line, i) => lines[i] === line),
	};
}

export function installPathReading(tui: TUI, options: ReadingOptions): () => void {
	const terminal = tui.terminal;
	const visits = new WeakMap<object, WeakMap<Component, Projection>>();
	const release = registerReadingProvider(tui, "path-links", (block: ReadingBlock) => {
		const { component, document, mode, visit, lines } = block;
		const renderer = tui.valueOf();
		const mounted = () => readingProvider(tui, "path-links") === registered && tui.valueOf() === renderer &&
			tui.terminal === terminal && tui.mode === mode && !Reflect.get(renderer, "stopped");
		if (!mounted()) return;
		let owners = visits.get(visit);
		if (!owners) visits.set(visit, owners = new WeakMap());
		const previous = owners.get(component);
		const projection = previous?.lines === lines && previous.unchanged() ? previous : project(lines);
		// Even an empty replacement must retire the old occurrence callbacks.
		owners.set(component, projection);
		if (!projection.items.length) return;
		const fullscreen = mode === "fullscreen";
		const openUrl = fullscreen ? Reflect.get(renderer, "openUrl") : undefined;
		const frame = Reflect.get(document, "childLines");
		const cwd = options.cwd();
		const targets: ReadingTarget[] = [];
		for (const { item, id } of projection.items) {
			const target = destination(item, cwd, fullscreen);
			if (!target) continue;
			const current = () => {
				// The host owns membership (including zero-height retained members).
				// Check the supplied projection, never a live render or native row.
				if (!mounted() || owners.get(component) !== projection || !projection.unchanged() ||
					Reflect.get(document, "childLines") !== frame) return false;
				if (fullscreen && Reflect.get(renderer, "openUrl") !== openUrl) return false;
				const live = destination(item, options.cwd(), fullscreen);
				return live?.address === target.address && live.detail === target.detail;
			};
			targets.push({
				kind: "link", id, row: item.row, label: truncateToWidth(item.label.trim(), 24, "…"),
				detail: target.detail, current,
				open() {
					if (!current()) return;
					if (fullscreen) {
						// Use the same wrapped opener as a click, including private paths.
						if (typeof openUrl === "function") openUrl.call(renderer, target.address);
					} else {
						// Main screen has no openUrl. The shared OS handler passes a
						// validated URL or absolute path as one argument, never a shell.
						void (options.open ?? openLocalPath)(target.address).catch(() => {});
					}
				},
			});
		}
		return { targets };
	});
	const registered = readingProvider(tui, "path-links");
	return release;
}
