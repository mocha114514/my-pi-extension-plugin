import { t } from "../../shared/i18n/index.ts";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { combine, difference } from "../data.ts";
import type { UsageLedger } from "./manager.ts";
import { quarantinePath, sourceExists, usesSyncedRows } from "./recorder.ts";
import { atomicWrite, errorCode, optionalRead } from "../storage.ts";
import type { Bucket, Journal, OwnerState, SourceSnapshot } from "../types.ts";

export async function cleanup(store: UsageLedger): Promise<void> {
	const identities = new Map<string, OwnerState>();
	const deletions: string[] = [];
	const changed: SourceSnapshot[] = [];
	let delta: Bucket[] = [];
	for (const [id, pending] of store.pending) {
		try {
			if (!(await sourceExists(store.root, id))) {
				store.pending.delete(id);
				continue;
			}
			const previous = await store.baseline(id);
			if (!previous) continue;
			// An invalid snapshot still carries the last trusted offset and totals.
			// Keep both the source and that journal reference, even for a dead owner.
			if (previous.invalid) {
				store.progress.incomplete = true;
				store.warn(`${id}: ${previous.invalid}`);
				continue;
			}
			const key = JSON.stringify(previous.owner);
			let state = identities.get(key);
			if (!state) {
				state = await store.probe(previous.owner);
				identities.set(key, state);
			}
			// A fence can appear between the scan and the owner probe. It affects
			// the report even when no cleanup is due. Preserve the existing retry reasons.
			const source = join(store.root, "now", `${id}.jsonl`);
			const quarantined = await optionalRead(quarantinePath(source)) !== undefined;
			if (quarantined) store.progress.incomplete = true;
			if (state !== "gone") {
				pending.reason = state;
				continue;
			}
			if (quarantined) {
				pending.reason = "Uncertain usage write";
				store.warn(id + ": " + pending.reason);
				continue;
			}
			// Read the final boundary only after the original process is confirmed gone.
			const current = await store.inspect(id, previous);
			if (!current) {
				store.progress.incomplete = true;
				pending.reason = "incomplete";
				continue;
			}
			if (current.invalid) {
				store.progress.incomplete = true;
				// Damage between scan and final inspection: commit the marker once.
				changed.push(current);
				store.warn(`${id}: ${current.invalid}`);
				continue;
			}
			if (current.endOffset !== previous.endOffset) {
				changed.push(current);
				delta = combine(
					delta,
					difference(current.totals, previous.totals) ?? [],
				);
			}
			// A crash before publication can leave a complete JSON body without
			// its LF and without a quarantine file. Retain it and its baseline.
			if (usesSyncedRows(id) && (await stat(source)).size !== current.endOffset) {
				store.progress.incomplete = true;
				pending.reason = "incomplete";
				continue;
			}
			deletions.push(id);
		} catch (error) {
			pending.reason = String(error);
			store.warn(`${id}: ${String(error)}`);
		}
	}
	await store.commit(delta, changed);
	for (const id of deletions) {
		try {
			await unlink(join(store.root, "now", `${id}.jsonl`));
		} catch (error) {
			if (errorCode(error) === "ENOENT") store.pending.delete(id);
			else {
				const pending = store.pending.get(id);
				if (pending) pending.reason = String(error);
				store.warn(t("usage.cleanupFailed", { id, error: String(error) }));
			}
			continue;
		}
		store.fault?.("delete");
		store.pending.delete(id);
		store.progress.removed++;
	}
	await store.savePending();
	store.update();
}

export async function sweep(store: UsageLedger): Promise<void> {
	const errorsBefore = store.progress.warnings.length;
	const journals: Journal[] = [];
	const best = new Map<string, { logId: number; file: SourceSnapshot }>();
	const recordDir = join(store.root, "record");
	const names = await readdir(recordDir);
	for (const name of names.sort()) {
		if (name.endsWith(".log-broken") || name.endsWith(".pending")) {
			try {
				await unlink(join(recordDir, name));
			} catch (error) {
				store.warn(`${name}: ${String(error)}`);
			}
			continue;
		}
		if (!/^\d{12}\.log$/.test(name)) continue;
		const id = Number(name.slice(0, 12));
		let journal: Journal;
		try {
			journal = await store.readJournal(id);
		} catch (error) {
			// A partial inventory can make an older snapshot look authoritative.
			// Neither a failed read nor a failed checksum permits dropping a
			// baseline or replacing it with an older one. Retry the sweep later.
			store.warn(error instanceof Error ? error.message : String(error));
			return;
		}
		if (id > store.ledger.lastLogId) continue;
		journals.push(journal);
		for (const file of journal.files) {
			const old = best.get(file.id);
			if (
				!old ||
				(!old.file.invalid && file.invalid) ||
				((!old.file.invalid || file.invalid) &&
					(file.endOffset > old.file.endOffset ||
						(file.endOffset === old.file.endOffset && id > old.logId)))
			)
				best.set(file.id, { logId: id, file });
		}
	}
	// A referenced journal may be missing from the listing altogether. Do
	// not let a retained predecessor roll the source back in that case either.
	for (const [id, pending] of store.pending) {
		const latest = best.get(id);
		if (!latest || latest.logId < pending.logId || latest.file.endOffset < pending.endOffset) {
			store.warn(`${id}: Missing baseline from journal ${pending.logId}`);
			return;
		}
	}
	for (const [id, entry] of best) {
		if (!(await sourceExists(store.root, id))) {
			store.pending.delete(id);
			continue;
		}
		store.pending.set(id, {
			id,
			logId: entry.logId,
			endOffset: entry.file.endOffset,
			...(entry.file.invalid ? { invalid: entry.file.invalid } : {}),
		});
	}
	await store.savePending();
	// Only sources represented in applied journals belong to this sweep.
	await store.scan([...best.keys()]);
	await cleanup(store);
	const references = new Set(
		[...store.pending.values()].map((value) => value.logId),
	);
	for (const journal of journals) {
		if (journal.id === store.ledger.lastLogId || references.has(journal.id))
			continue;
		let covered = true;
		for (const file of journal.files) {
			if (!(await sourceExists(store.root, file.id))) continue;
			const pending = store.pending.get(file.id);
			if (!pending || pending.logId <= journal.id) {
				covered = false;
				break;
			}
			const next = await store.baseline(file.id);
			if (
				!next ||
				(!next.invalid &&
					(file.invalid ||
						next.endOffset < file.endOffset ||
						!difference(next.totals, file.totals)))
			) {
				covered = false;
				break;
			}
		}
		if (!covered) continue;
		try {
			await unlink(store.journalPath(journal.id));
		} catch (error) {
			if (errorCode(error) !== "ENOENT")
				store.warn(t("usage.journalError", { id: journal.id, error: String(error) }));
		}
	}
	if (store.progress.warnings.length === errorsBefore) {
		store.ledger = { ...store.ledger, lastSweepAt: store.now() };
		await atomicWrite(
			join(store.root, "ledger.json"),
			`${JSON.stringify(store.ledger)}\n`,
		);
	}
	store.update();
}
