import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChristinaRpcClient } from "../../rpc-client.ts";
import { serveInspection } from "../../tool-pages/inspection.ts";
import { offerPages } from "./page-transport.ts";
import { openTreeChannel, TREE_CHANNEL_PREFIX, type VerifiedTree } from "./tree-protocol.ts";

export type { VerifiedTree } from "./tree-protocol.ts";

export function registerWorkerTreeChannel(pi: ExtensionAPI): () => string | undefined {
	let active: { instanceId: string; channel: Awaited<ReturnType<typeof openTreeChannel>> } | undefined;
	let epoch = 0;
	const close = () => {
		epoch++;
		const previous = active;
		active = undefined;
		previous?.channel.close();
	};
	pi.on("session_shutdown", close);
	pi.on("session_start", async (_event, ctx) => {
		close();
		const started = epoch;
		// This public identifier rotates even when a reload reopens the same archive.
		// It is independent of the private capability that authenticates the channel.
		const instanceId = randomUUID();
		try {
			const session = ctx.sessionManager;
			const binding = { sessionId: session.getSessionId(), instanceId };
			const assertCurrent = () => {
				if (active?.instanceId !== instanceId || session !== ctx.sessionManager || session.getSessionId() !== binding.sessionId) {
					throw new Error("Worker tree binding is no longer active.");
				}
			};
			const channel = await openTreeChannel(() => {
				assertCurrent();
				return { ...binding, leafId: session.getLeafId(), tree: session.getTree() };
			}, query => {
				assertCurrent();
				const page = serveInspection(session, binding, query);
				assertCurrent();
				return page;
			});
			if (started !== epoch) { channel.close(); return; }
			active = { instanceId, channel };
			assertCurrent();
			ctx.ui.notify(offerPages(channel, binding), "info");
			ctx.ui.notify(`${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`, "info");
		} catch {
			// Without the channel there is no attested instance and no navigation.
			if (started === epoch) close();
		}
	});
	return () => active?.instanceId;
}

export function fetchVerifiedTree(client: Pick<ChristinaRpcClient, "getVerifiedTree">, signal?: AbortSignal): Promise<VerifiedTree> {
	return client.getVerifiedTree(signal);
}
