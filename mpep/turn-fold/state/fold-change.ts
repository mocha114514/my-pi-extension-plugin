// The fold model belongs to the transcript most recently collected by
// syncFromSessionHistory. Do not retain a renderer or replay a change into a
// later transcript. Several changes before one paint count as one transition.
let active: WeakRef<object> | undefined;
const changed = new WeakSet<object>();

export function bindFoldTranscript(transcript: object): void {
	active = new WeakRef(transcript);
}

export function markFoldChange(transcript = active?.deref()): void {
	if (transcript) changed.add(transcript);
}

export function takeFoldChange(transcript: object): boolean {
	return changed.delete(transcript);
}
