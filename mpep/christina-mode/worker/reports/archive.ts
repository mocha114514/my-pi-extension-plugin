import * as path from "node:path";
import { reportPin, statReportPath } from "../../storage/report-files.ts";
import { reportSlotPin } from "../../storage/report-mailbox.ts";
import { readSessionHeader } from "../session/files.ts";

/** Both endpoints independently pin the exact launch file and its slot. This
 * proves identity, not append-only retention: dispatch still uses inline bodies.
 * No filesystem path from a peer is ever opened. */
export function reportArchive(slot: string, sessionId: string, file: string | undefined) {
	if (!file || !path.isAbsolute(file) || path.dirname(file) !== slot) return;
	// An exact legacy pin can have a nonstandard basename. Do not apply
	// the stricter append-only reference naming rules to ordinary launches.
	if (!file.endsWith(".jsonl")) return;
	const source = reportPin(statReportPath(file));
	const header = readSessionHeader(file, true);
	if (header?.id !== sessionId || header.version !== 3) return;
	const parent = {
		workerId: path.basename(slot),
		storageKey: path.basename(path.dirname(path.dirname(slot))),
	};
	const pin = reportSlotPin(slot, parent);
	return {
		proof: JSON.stringify([parent.storageKey, parent.workerId, pin, path.basename(file), source, header.timestamp]),
		current() {
			try {
				if (reportSlotPin(slot, parent) !== pin || reportPin(statReportPath(file)) !== source) return false;
				const live = readSessionHeader(file, true);
				return live?.id === sessionId && live.version === 3 && live.timestamp === header.timestamp;
			} catch { return false; }
		},
	};
}
