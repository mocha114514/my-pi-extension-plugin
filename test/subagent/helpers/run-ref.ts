import assert from "node:assert/strict";

/** Select via the public list, not an internal metadata field or a name-only mutation. */
export async function queryRunRef(
	runner: { call(name: string, args: object): Promise<{ details: { instances: { instanceId: string; runRef?: string }[] } }> },
	id: string,
): Promise<string> {
	const { details } = await runner.call("subagent_list", {});
	const ref = details.instances.find(entry => entry.instanceId === id)?.runRef;
	assert.ok(ref, `No current runRef for ${id}`);
	return ref;
}
