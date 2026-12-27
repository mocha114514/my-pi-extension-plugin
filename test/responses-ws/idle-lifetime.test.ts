import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type * as Pi from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type * as PiAi from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ResponsesWsPoolOptions } from "../../mpep/responses-ws/ws-client.ts" with { "resolution-mode": "import" };

const root = join(__dirname, "../..");
const rootManifest = pathToFileURL(join(root, "package.json"));
const minute = 60_000;
// Beyond the first SDK backoff (including jitter). No changes to the retry policy.
const recovery = 2_000;

/** Only the physical adapter and clock are fake. SDK 6 owns reconnects,
 * including its asynchronous sleep, socket swap and permanent close. */
async function transport(t: TestContext) {
    // Patch the same ESM class used by the pool, not the separate CommonJS export.
    const { resolve } = await import("import-meta-resolve");
    const { ResponsesWS } = await import(resolve("openai/resources/responses/ws", rootManifest.href));
    const { ResponsesWsPool } = await import("../../mpep/responses-ws/ws-client.ts");
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const http = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected HTTP fallback"));
    t.after(() => assert.equal(http.mock.callCount(), 0));
    const wire = { autoOpen: true, sockets: [] as Socket[], writes: [] as string[], pings: 0, reply: [] as object[] };

    class Socket extends EventEmitter {
        readonly platformSocket = this;
        readyState = 0;

        open() {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.emit("open");
        }
        send(bytes: string) {
            wire.writes.push(bytes);
            for (const event of wire.reply) this.emit("message", JSON.stringify(event), false);
        }
        ping(data: Buffer) {
            wire.pings++;
            this.emit("pong", data);
        }
        close(code = 1000) {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.emit("close", code, "");
        }
        terminate() { this.close(1006); }
    }

    t.mock.method(ResponsesWS.prototype as unknown as { _createSocket(): Socket }, "_createSocket", () => {
        const socket = new Socket();
        wire.sockets.push(socket);
        if (wire.autoOpen) queueMicrotask(() => socket.open());
        return socket;
    });
    async function tick(ms: number) {
        t.mock.timers.tick(ms);
        await setImmediate();
    }
    return { wire, tick, ResponsesWsPool };
}

async function fixture(t: TestContext, options: ResponsesWsPoolOptions) {
    const { wire, tick, ResponsesWsPool } = await transport(t);
    const pool = new ResponsesWsPool(options);
    t.after(() => pool.dispose());
    const url = new URL("https://fixture.invalid/v1/responses");
    const context = { provider: "fixture", sessionId: "same-key", env: { no_proxy: "*" } };
    const acquire = () => pool.acquire(url, new Headers(), context);
    const lease = await acquire();
    lease.send({ type: "response.create" });
    return { pool, wire, tick, acquire, lease, initial: wire.sockets[0] };
}

test("WS idle: one real Pi branch summary retires despite repeated successful idle recovery", async t => {
    const previous = process.env;
    const dir = join(root, "vb-test", "ws-idle-" + randomUUID());
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", NO_PROXY: "*",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false",
    };
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
    });
    const { resolve } = await import("import-meta-resolve");
    const { devDependencies } = JSON.parse(fs.readFileSync(rootManifest, "utf8"));
    const sdkName = "@earendil-works/pi-coding-agent";
    const entry = resolve(sdkName, rootManifest.href);
    const sdk: typeof Pi = await import(entry);
    const ai: typeof PiAi = await import(resolve("@earendil-works/pi-ai", rootManifest.href));
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
    assert.equal(sdk.VERSION, devDependencies[sdkName]);
    assert.equal(sdk.getAgentDir(), dir);
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    t.after(() => runtime.dispose());
    const base = runtime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(base);
    const model = { ...base, baseUrl: "https://fixture.invalid/v1" };
    await runtime.setRuntimeApiKey(model.provider, "offline-fixture");
    const settingsManager = sdk.SettingsManager.inMemory({
        cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const sessionManager = sdk.SessionManager.inMemory(dir);
    const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
    const loaded = resourceLoader.getExtensions();
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        if (args[0] === join(dir, "mpep-cache", "plugins.json")) {
            return JSON.stringify({ version: 1, enabled: { "responses-ws": true } });
        }
        return read(...args);
    });
    t.mock.method(fs.promises, "readFile", async (file: string) => {
        assert.equal(file, join(dir, "models.json"));
        return JSON.stringify({ providers: { openai: { models: [{ id: model.id, ws: true }] } } });
    });
    syncBuiltinESMExports();
    loaded.extensions.push(await loadExtensionFromFactory(ws, dir, sdk.createEventBus(), loaded.runtime));
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, model, modelRuntime: runtime, settingsManager, sessionManager, resourceLoader, tools: [],
    });
    t.after(() => session.dispose());
    const { wire, tick, ResponsesWsPool } = await transport(t);
    const acquire = t.mock.method(ResponsesWsPool.prototype, "acquire");
    const errors: string[] = [];
    await session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });
    const target = sessionManager.appendMessage({ role: "user", content: "fixture-branch", timestamp: Date.now() });
    const item = {
        type: "message", role: "assistant", id: "msg_summary", status: "completed",
        content: [{ type: "output_text", text: "Synthetic summary", annotations: [] }],
    };
    wire.reply.push(
        { type: "response.created", response: { id: "resp_summary", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_summary", status: "completed", output: [item] } },
    );
    const result = await session.navigateTree(target, { summarize: true });
    assert.ok(result.summaryEntry?.summary.includes("Synthetic summary"));
    assert.deepEqual(errors, []);
    assert.match(wire.writes[0], /<conversation>.*fixture-branch/);
    const route = acquire.mock.calls[0].arguments[2].sessionId;
    assert.ok(route && route !== sessionManager.getSessionId(), "Pi assigned a one-off summary routing ID");

    const start = Date.now();
    for (let i = 1; i <= 6; i++) {
        await tick(8 * minute);
        wire.sockets.at(-1)!.close(1006);
        await tick(recovery);
        assert.equal(wire.sockets.length, i + 1);
        assert.equal(wire.sockets[i].readyState, 1);
    }
    await tick(55 * minute - (Date.now() - start) - 1);
    assert.ok(wire.pings > 0);
    assert.equal(wire.sockets.at(-1)!.readyState, 1);
    await tick(1);
    assert.equal(wire.sockets.at(-1)!.readyState, 3, "idle deadline belongs to the entry, not the last socket");
    await tick(recovery);
    assert.equal(wire.sockets.length, 7);
    assert.equal(acquire.mock.callCount(), 1);
    assert.equal(wire.writes.length, 1);
});

test("WS idle: F08 reuses a recovered socket; a new lease cancels the previous idle deadline", async t => {
    const { wire, lease, acquire, initial, tick } = await fixture(t, { idleTimeoutMs: 5_000, maxConnectionAgeMs: 30_000 });
    lease.release(true);
    await tick(1_000);
    initial.close(1006);
    await tick(recovery);
    assert.equal(wire.writes.length, 1, "idle recovery never resubmits");
    await tick(1_999);
    const next = await acquire();
    next.send({ type: "response.create" });
    assert.equal(wire.sockets.length, 2);
    assert.equal(wire.writes.length, 2);
    await tick(5_001);
    assert.equal(next.interrupted.aborted, false);
    assert.equal(wire.sockets[1].readyState, 1);
    next.release(true);
    await tick(4_999);
    assert.equal(wire.sockets[1].readyState, 1);
    await tick(1);
    assert.equal(wire.sockets[1].readyState, 3);
});

test("WS idle: recent business gets a new idle window, not the predecessor's physical age", async t => {
    const { wire, lease, acquire, initial, tick } = await fixture(t, { maxConnectionAgeMs: 10_000 });
    lease.release(true);
    await tick(9_000);
    const recent = await acquire();
    recent.send({ type: "response.create" });
    recent.release(true);
    await tick(500);
    initial.close(1006);
    await tick(recovery);
    // The retired socket's age limit was 10 s. The last lease ended at 9 s,
    // so the replacement can remain idle until 19 s, not until 21.5 s.
    assert.equal(wire.sockets.length, 2);
    await tick(7_499);
    assert.equal(wire.sockets[1].readyState, 1);
    await tick(1);
    assert.equal(wire.sockets[1].readyState, 3);
    assert.equal(wire.writes.length, 2);
});

test("WS idle: a physical age limit never interrupts active work or permits reuse after release", async t => {
    const { wire, lease, acquire, initial, tick } = await fixture(t, { maxConnectionAgeMs: 5_000 });
    lease.release(true);
    await tick(4_999);
    const active = await acquire();
    active.send({ type: "response.create" });
    await tick(2);
    assert.equal(initial.readyState, 1);
    assert.equal(active.interrupted.aborted, false);
    active.release(true);
    assert.equal(initial.readyState, 3);
    assert.equal(wire.sockets.length, 1);
});

for (const [idleTimeoutMs, maxConnectionAgeMs] of [[5_000, 30_000], [30_000, 5_000]]) {
    test("WS idle: recovery respects the shorter budget, idle=" + idleTimeoutMs + " age=" + maxConnectionAgeMs, async t => {
        const { wire, lease, initial, tick } = await fixture(t, { idleTimeoutMs, maxConnectionAgeMs });
        lease.release(true);
        await tick(1_000);
        initial.close(1006);
        await tick(recovery);
        await tick(1_999);
        assert.equal(wire.sockets[1].readyState, 1);
        await tick(1);
        assert.equal(wire.sockets[1].readyState, 3);
    });
}

test("WS idle: interruption released into recovery starts the budget at release, not at reopen", async t => {
    const { wire, lease, initial, tick } = await fixture(t, { idleTimeoutMs: 5_000 });
    initial.close(1006);
    assert.ok(lease.interrupted.aborted);
    await tick(500);
    lease.release(false, true);
    await tick(recovery);
    await tick(2_999);
    assert.equal(wire.sockets[1].readyState, 1);
    await tick(1);
    assert.equal(wire.sockets[1].readyState, 3);
    assert.equal(wire.writes.length, 1);
});

test("WS idle: expiry during SDK backoff prevents the next physical connection", async t => {
    const { pool, wire, lease, initial, tick } = await fixture(t, { idleTimeoutMs: 5_000 });
    lease.release(true);
    await tick(4_500);
    initial.close(1006);
    await tick(500);
    assert.equal(pool["entries"].size, 0);
    await tick(recovery);
    assert.equal(wire.sockets.length, 1);
});

test("WS idle: expiry closes a pending recovery, not the new lease for the same key", async t => {
    const { pool, wire, lease, initial, tick, acquire } = await fixture(t, { idleTimeoutMs: 5_000 });
    lease.release(true);
    wire.autoOpen = false;
    await tick(2_000);
    initial.close(1006);
    await tick(recovery);
    const pending = wire.sockets[1];
    assert.equal(pending.readyState, 0);
    wire.autoOpen = true;
    const next = await acquire();
    next.send({ type: "response.create" });
    await tick(1_000);
    assert.equal(pending.readyState, 3);
    pending.emit("open");
    await tick(recovery);
    assert.equal(pool["entries"].size, 1);
    assert.equal(wire.sockets.length, 3);
    assert.equal(wire.sockets[2].readyState, 1);
    assert.equal(next.interrupted.aborted, false);
    next.release(true);
    (await acquire()).release(false);
    assert.equal(wire.sockets.length, 3);
    assert.equal(wire.writes.length, 2);
});

test("WS idle: a delayed timer cannot lend an expired entry", async t => {
    let now = 0;
    const { wire, lease, acquire, initial } = await fixture(t, { now: () => now, idleTimeoutMs: 5_000 });
    lease.release(true);
    now = 5_000;
    const next = await acquire();
    assert.equal(initial.readyState, 3);
    assert.equal(wire.sockets.length, 2);
    next.release(false);
});

test("WS idle: zero still allows same-turn reuse but expires on the next timer turn", async t => {
    const { wire, lease, initial, tick, acquire } = await fixture(t, { idleTimeoutMs: 0 });
    lease.release(true);
    assert.equal(initial.readyState, 1);
    const next = await acquire();
    assert.equal(wire.sockets.length, 1);
    next.release(true);
    assert.equal(initial.readyState, 1);
    await tick(1);
    assert.equal(initial.readyState, 3);
});

test("WS idle: zero age disables reuse immediately", async t => {
    const { lease, initial } = await fixture(t, { maxConnectionAgeMs: 0 });
    lease.release(true);
    assert.equal(initial.readyState, 3);
});
