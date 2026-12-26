import { createHash, randomBytes } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import {
	createConnection,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import { join, resolve } from "node:path";
import { isObject } from "../data.ts";
import { probeOwner } from "../process/index.ts";
import { validOwner } from "../storage.ts";
import {
	type PriceEndpoint,
	type Probe,
	type SourceHeader,
	sourceIdPattern,
} from "../types.ts";

const limit = 4096;
const timeout = 2500;

// Reload can replace the module graph without replacing the JS realm. Share only
// exact digests of confirmed local closures, never receivers or their tickets.
const retiredSlot = Symbol.for("mpep.usage.retired-price-endpoints.v1");
const shared = globalThis as typeof globalThis & { [retiredSlot]?: Set<string> };
const retired = shared[retiredSlot] ??= new Set<string>();
const retirementLimit = 4096;

function endpointDigest({ config, port, token }: PriceEndpoint): string {
	return createHash("sha256").update(`${config}:${port}:${token}`).digest("hex");
}

function rememberRetirement(digest: string): void {
	retired.add(digest);
	// Eviction restores ordinary probing, never an assumption about liveness.
	if (retired.size > retirementLimit) retired.delete(retired.values().next().value!);
}

function validEndpoint(value: unknown): value is PriceEndpoint {
	return (
		isObject(value) &&
		Number.isInteger(value.port) &&
		Number(value.port) > 0 &&
		Number(value.port) <= 65535 &&
		typeof value.token === "string" &&
		/^[a-f0-9]{64}$/.test(value.token) &&
		typeof value.config === "string" &&
		/^[a-f0-9]{64}$/.test(value.config)
	);
}

export async function notificationHeader(
	root: string,
	id: string,
): Promise<SourceHeader | undefined> {
	if (!sourceIdPattern.test(id)) return undefined;
	const handle = await open(join(root, "now", `${id}.jsonl`), "r");
	try {
		const buffer = Buffer.alloc(limit);
		const { bytesRead } = await handle.read(buffer, 0, limit, 0);
		const end = buffer.subarray(0, bytesRead).indexOf(10);
		if (end < 0) return undefined;
		const header: unknown = JSON.parse(
			buffer.subarray(0, end).toString("utf8"),
		);
		if (
			!isObject(header) ||
			header.type !== "header" ||
			header.version !== 1 ||
			header.id !== id ||
			!validOwner(header.owner)
		)
			return undefined;
		if (!validEndpoint(header.notify)) return undefined;
		return header as unknown as SourceHeader;
	} finally {
		await handle.close();
	}
}

type RefreshResult = "confirmed" | "failed" | "retired";

// Only an undelivered attempt (undefined) can be retried. A negative reply or
// lost acknowledgement may already include the peer's one model switch.
function requestRefresh(endpoint: PriceEndpoint, digest: string): Promise<RefreshResult | undefined> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
		let response = "";
		let finished = false;
		let sent = false;
		const finish = (result?: RefreshResult) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result ?? (sent ? "failed" : undefined));
		};
		const timer = setTimeout(() => finish(), timeout);
		socket.on("error", () => finish());
		socket.on("close", () => finish());
		socket.on("connect", () => {
			if (finished) return;
			// The listener may have retired while the connection was pending.
			if (retired.has(digest)) return finish("retired");
			sent = true;
			socket.write(
				`${JSON.stringify({ version: 1, type: "models_changed", token: endpoint.token, config: endpoint.config })}\n`,
			);
		});
		socket.on("data", (data: Buffer) => {
			response += data.toString("utf8");
			if (response.length > limit) finish("failed");
			else if (response.includes("\n")) finish(response === "OK\n" ? "confirmed" : "failed");
		});
	});
}

async function deliverRefresh(endpoint: PriceEndpoint, digest: string): Promise<RefreshResult> {
	for (let attempt = 0; attempt < 2; attempt++) {
		// Check again after the owner probe and before retrying a failed connection.
		if (retired.has(digest)) return "retired";
		const result = await requestRefresh(endpoint, digest);
		if (result !== undefined) return result;
	}
	return retired.has(digest) ? "retired" : "failed";
}

export async function sendPriceRefresh(endpoint: PriceEndpoint): Promise<boolean> {
	return (await deliverRefresh(endpoint, endpointDigest(endpoint))) === "confirmed";
}

interface Receiver {
	server: Server;
	digest?: string;
}

export class PriceSync {
	private readonly root: string;
	private readonly config: string;
	private readonly refresh: () => Promise<void>;
	private readonly probe: Probe;
	private readonly sockets = new Set<Socket>();
	private receiver: Receiver | undefined;
	private queue = Promise.resolve();
	private broadcast = Promise.resolve();
	private stopped = false;
	endpoint: PriceEndpoint | undefined;

	constructor(
		root: string,
		config: string,
		refresh: () => Promise<void>,
		probe: Probe = probeOwner,
	) {
		this.root = root;
		const path = resolve(config);
		this.config = createHash("sha256")
			.update(process.platform === "win32" ? path.toLowerCase() : path)
			.digest("hex");
		this.refresh = refresh;
		this.probe = probe;
	}

	async start(): Promise<PriceEndpoint> {
		const token = randomBytes(32).toString("hex");
		const server = createServer((socket) => {
			this.sockets.add(socket);
			socket.unref();
			const timer = setTimeout(() => socket.destroy(), timeout);
			socket.on("close", () => {
				clearTimeout(timer);
				this.sockets.delete(socket);
			});
			socket.on("error", () => socket.destroy());
			let message = "";
			let received = false;
			socket.on("data", (data: Buffer) => {
				if (received) return;
				message += data.toString("utf8");
				if (message.length > limit) {
					socket.destroy();
					return;
				}
				if (!message.includes("\n")) return;
				received = true;
				let value: unknown;
				try {
					value = JSON.parse(message);
				} catch {
					socket.destroy();
					return;
				}
				if (
					!isObject(value) ||
					value.version !== 1 ||
					value.type !== "models_changed" ||
					value.token !== token ||
					value.config !== this.config ||
					this.stopped
				) {
					socket.destroy();
					return;
				}
				void this.refreshLocal().then(
					() => socket.end("OK\n"),
					() => socket.end("ERROR\n"),
				);
			});
		});
		const receiver: Receiver = { server };
		this.receiver = receiver;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		server.on("error", () => {});
		server.unref();
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Price receiver did not start");
		this.endpoint = { port: address.port, token, config: this.config };
		// Bind proof to this listener before exposing its mutable ticket to callers.
		receiver.digest = endpointDigest(this.endpoint);
		return this.endpoint;
	}

	// A local save knows its provider; peer notifications carry no model identity.
	refreshLocal(refresh = this.refresh): Promise<void> {
		const task = this.queue.then(async () => {
			if (this.stopped) throw new Error("Price refresh stopped");
			await refresh();
		});
		this.queue = task.catch(() => {});
		return task;
	}

	notifyPeers(onFailure: (count: number) => void): void {
		this.broadcast = this.broadcast
			.then(async () => {
				const files = await readdir(join(this.root, "now"));
				const seen = new Set<string>();
				const owners = new Map<string, ReturnType<Probe>>();
				let failed = 0;
				for (const file of files) {
					if (this.stopped) break;
					if (!file.endsWith(".jsonl")) continue;
					const header = await notificationHeader(
						this.root,
						file.slice(0, -6),
					).catch(() => undefined);
					const endpoint = header?.notify;
					if (
						!header ||
						!endpoint ||
						endpoint.config !== this.config ||
						endpoint.token === this.endpoint?.token
					)
						continue;
					const digest = endpointDigest(endpoint);
					if (retired.has(digest) || seen.has(digest)) continue;
					seen.add(digest);
					const owner = JSON.stringify(header.owner);
					if (!owners.has(owner))
						owners.set(
							owner,
							this.probe(header.owner).catch(() => "unknown"),
						);
					if ((await owners.get(owner)) !== "alive") continue;
					if ((await deliverRefresh(endpoint, digest)) === "failed") failed++;
				}
				if (failed && !this.stopped) onFailure(failed);
			})
			.catch(() => {
				if (!this.stopped) onFailure(1);
			});
	}

	async flush(): Promise<void> {
		await this.broadcast;
		await this.queue;
	}

	/** Roll back just the listener on a failed startup. A retry still needs the refresh queue. */
	async stopReceiver(): Promise<void> {
		const receiver = this.receiver;
		this.receiver = undefined;
		this.endpoint = undefined;
		for (const socket of this.sockets) socket.destroy();
		if (receiver?.server.listening) {
			await new Promise<void>((resolve) => {
				receiver.server.close(error => {
					if (!error && receiver.digest) rememberRetirement(receiver.digest);
					resolve();
				});
			});
		}
	}

	async close(): Promise<void> {
		this.stopped = true;
		await this.stopReceiver();
		await this.flush();
	}
}
