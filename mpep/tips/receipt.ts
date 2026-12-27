import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { TipsState } from "./model.ts";

type Manager = ExtensionContext["sessionManager"];
type Notice = Extract<SessionEntry, { type: "custom_message" }>;
export type TipReceipt = Readonly<{ generation: symbol; milestone: boolean }>;
type Reader = (owner: object, entry: Notice) => TipReceipt | undefined;

// Pi keeps the original tool schema in getAllTools across Jiti graphs. Only
// the extension's private reader crosses that boundary, never a writable
// registry. A non-enumerable symbol is absent from the JSON schema and POST.
const lookup = Symbol.for("mpep.tips.read-issue.v1");
const source = fileURLToPath(new URL("./index.ts", import.meta.url));

export function readTipReceipt(api: Pick<ExtensionAPI, "getAllTools">, owner: object, entry: Notice) {
	const tools = api.getAllTools().filter(tool => tool.name === "tips");
	if (tools.length !== 1 || tools[0].sourceInfo.path !== source) return;
	const params = tools[0].parameters;
	const reader = Object.getOwnPropertyDescriptor(params, lookup)?.value as Reader | undefined;
	return reader?.(owner, entry);
}

function stateEntry(manager: Manager) {
	return manager.getEntries().findLast(entry => entry.type === "custom" && entry.customType === "mpep.tips.state.v1");
}

function generation(manager: Manager, state: TipsState) {
	const archive = stateEntry(manager);
	if (archive?.type !== "custom" || !state.tips.length) return;
	const original = structuredClone(state);
	const header = manager.getHeader();
	const id = manager.getSessionId();
	const token = Symbol();
	const issued = new WeakMap<Notice, { original: Notice; receipt: TipReceipt }>();

	// Check at issue time as well as at lookup: changing a reminder while
	// it is being issued and restoring it afterwards must not mint a receipt.
	const current = () => manager.getHeader() === header && manager.getSessionId() === id &&
		stateEntry(manager) === archive && isDeepStrictEqual(archive.data, original) && isDeepStrictEqual(state, original);

	return {
		manager, current,
		record(parent: string | null, content: string, milestone: boolean) {
			const entry = manager.getLeafEntry();
			if (entry?.type !== "custom_message" || entry.customType !== "tips-reminder" ||
				entry.id === parent || entry.parentId !== parent || entry.display !== false ||
				entry.details !== undefined || entry.content !== content) return;
			issued.set(entry, {
				original: { ...entry },
				receipt: Object.freeze({ generation: token, milestone }),
			});
		},
		read(owner: object, entry: Notice) {
			const stamp = issued.get(entry);
			if (!stamp || manager !== owner || manager.getEntry(entry.id) !== entry ||
				!isDeepStrictEqual(entry, stamp.original) || !current()) return;
			return stamp.receipt;
		},
	};
}

/** One writer per registered Tips instance. Evidence is optional: it must
 * never affect normal reminder delivery, including on a partial SDK host. */
export function createTipIssuer(parameters: object) {
	let current: ReturnType<typeof generation>;
	const read: Reader = (owner, entry) => current?.read(owner, entry);
	Object.defineProperty(parameters, lookup, { value: read });
	return {
		reset(manager?: Manager, state?: TipsState) {
			current = undefined;
			if (!manager || !state) return;
			try { current = generation(manager, state); } catch { /* No live state witness. */ }
		},
		// Only an immediate child of the pre-send leaf can be attested.
		// Never try to match a later queue flush by text or timestamp.
		before(content: string, milestone: boolean) {
			const active = current;
			if (!active) return;
			try {
				if (!active.current()) return;
				const parent = active.manager.getLeafId();
				return () => {
					try {
						if (active === current) active.record(parent, content, milestone);
					} catch { /* Delivery already happened. */ }
				};
			} catch { return; }
		},
	};
}
