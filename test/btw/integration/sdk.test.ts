import assert from "node:assert/strict";
import test from "node:test";
import { isolate } from "../request/offline.ts";

test("BTW4: the verifier and sender are the host's dedicated Responses exports", async t => {
	const { state } = isolate(t);
	const { responsesSdk } = await import("../../../mpep/btw/responses-sdk.ts");
	const shared = await import("@earendil-works/pi-ai/api/openai-responses-shared");
	const responses = await import("@earendil-works/pi-ai/api/openai-responses");
	const pair = responsesSdk();
	assert.equal(pair.prepareResponsesPrompt, shared.prepareResponsesPrompt);
	assert.equal(pair.streamSimple, responses.streamSimple);
	assert.equal(state.network, 0);
});
