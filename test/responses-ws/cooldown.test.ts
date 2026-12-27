import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const windowMs = 30 * 60_000;
const created = { type: "response.created", response: { id: "resp_fixture" } };
const completed = { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [] } };
const refused = { type: "error", error: { code: "weekly_limit", message: "Refused" } };

/** Only the network edges are synthetic. Pi owns the clocked retries, session
 * events and Responses parser. Count business sends separately from opens. */
async function fixture(t: TestContext) {
    const previous = process.env;
    const dir = join(process.cwd(), "vb-test", `cooldown-${randomUUID()}`);
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline", NO_PROXY: "*", JITI_FS_CACHE: "false",
    };
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
    });
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(process.cwd(),
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    const wire = {
        exits: "", opens: 0, handshake: undefined as Error | undefined,
        ws: "success", http: [created, completed] as object[], status: 200, onPost: () => {},
    };
    t.mock.method(globalThis, "fetch", async () => {
        wire.exits += "S";
        wire.onPost();
        return new Response(wire.http.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            status: wire.status, headers: { "Content-Type": "text/event-stream" },
        });
    });
    class Socket extends EventEmitter {
        platformSocket = this;
        readyState = 0;
        send() {
            wire.exits += "W";
            if (wire.ws === "disconnect") return this.close(1006);
            if (wire.ws === "refused") return this.emit("message", JSON.stringify(refused), false);
            this.emit("message", JSON.stringify(created), false);
            if (wire.ws === "lost") return this.close(1006);
            this.emit("message", JSON.stringify(completed), false);
        }
        ping(data: unknown) { this.emit("pong", data); }
        close(code = 1000) {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.emit("close", code, "");
        }
        terminate() { this.close(1006); }
    }
    const prototype = ResponsesWS.prototype as unknown as { _createSocket(): Socket };
    t.mock.method(prototype, "_createSocket", () => {
        const socket = new Socket();
        wire.opens++;
        queueMicrotask(() => {
            if (wire.handshake) {
                socket.emit("error", wire.handshake);
                socket.close(1006);
            } else {
                socket.readyState = 1;
                socket.emit("open");
            }
        });
        return socket;
    });
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    async function start(mode: "rpc" | "tui" | "print", retries = 0) {
        const runtime = await sdk.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
        });
        await runtime.setRuntimeApiKey("openai", "sk-offline");
        const models = runtime.getModels("openai").filter(m => m.api === "openai-responses").slice(0, 2)
            .map(m => ({ ...m, baseUrl: "https://fixture.invalid/v1" }));
        assert.equal(models.length, 2);
        const settingsManager = sdk.SettingsManager.inMemory({
            cacheWarming: "off", compaction: { enabled: false }, retry: { maxRetries: retries, baseDelayMs: 100 },
        });
        const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        const loaded = resourceLoader.getExtensions();
        loaded.extensions.push(await loadExtensionFromFactory(ws, dir, sdk.createEventBus(), loaded.runtime));
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, model: models[0], modelRuntime: runtime, settingsManager, resourceLoader,
            sessionManager: sdk.SessionManager.inMemory(dir), noTools: "all",
        });
        t.after(async () => { session.dispose(); await runtime.dispose(); });
        const read = t.mock.method(fs, "readFile", async (file: unknown) => {
            assert.equal(file, join(dir, "models.json"));
            return JSON.stringify({ providers: { openai: { models: models.map(({ id }) => ({ id, ws: true })) } } });
        });
        syncBuiltinESMExports();
        const bind = () => session.bindExtensions({ mode, onError: e => assert.fail(e.error) });
        try { await bind(); } finally { read.mock.restore(); syncBuiltinESMExports(); }
        let retriesStarted = 0;
        session.subscribe(event => { if (event.type === "auto_retry_start") retriesStarted++; });
        async function run(expected: string) {
            const from = wire.exits.length;
            let finished = false;
            const pending = session.prompt("synthetic", mode === "rpc" ? { source: "rpc" } : {})
                .finally(() => { finished = true; });
            if (retries) {
                for (let i = 0; !finished && i < 30; i++) {
                    await setImmediate();
                    if (!finished) t.mock.timers.tick(100);
                }
                assert.ok(finished);
            }
            await pending;
            assert.equal(wire.exits.slice(from), expected);
        }
        async function sideRequest() {
            return runtime.streamSimple(models[0], ai.normalizeContext({ messages: [] }), {
                sessionId: "synthetic-summary", disableContinuation: true,
            }).result();
        }
        return { session, models, bind, run, sideRequest, retriesStarted: () => retriesStarted };
    }
    async function cool(run: (expected: string) => Promise<void>) {
        wire.handshake = Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
        await run("S");
        wire.handshake = undefined;
    }
    return { wire, start, cool };
}

test("WS cooldown: no sliding deadline, UI rebind, scope isolation and one passive recovery", async t => {
    const { wire, start, cool } = await fixture(t);
    const { run, bind, session, models, sideRequest } = await start("tui");
    await cool(run);
    await bind();
    await run("S");
    assert.equal(wire.opens, 1);
    assert.equal((await sideRequest()).stopReason, "stop");
    assert.equal(wire.exits, "SSW", "an independent stream must not inherit the main cooldown");
    await session.setModel(models[1]);
    await run("W");
    await session.setModel({ ...models[0], baseUrl: "https://other.invalid/v1" });
    await run("W");
    await session.setModel(models[0]);
    const independent = await start("rpc");
    await independent.run("W");
    t.mock.timers.tick(windowMs - 1);
    await run("S");
    const before = wire.exits;
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(wire.exits, before);
    await run("W");
    await run("W");
});

for (const retries of [0, 3]) {
    test(`WS cooldown: failed RPC probe never submits on its own, retries=${retries}`, async t => {
        const { wire, start, cool } = await fixture(t);
        const { run, retriesStarted } = await start("rpc", retries);
        await cool(run);
        t.mock.timers.tick(windowMs);
        wire.ws = "disconnect";
        await run(retries ? "WS" : "W");
        assert.equal(retriesStarted(), retries ? 1 : 0);
        wire.ws = "success";
        await run("S");
        t.mock.timers.tick(windowMs);
        await run("W");
    });
}

test("WS cooldown: only proven connection faults and successful fallback results qualify", async t => {
    const { wire, start, cool } = await fixture(t);
    const { run, session } = await start("rpc");
    session.agent.transport = "sse";
    await run("S");
    session.agent.transport = "auto";
    for (const error of [
        new Error("ECONNREFUSED"),
        new Error("Unexpected server response: 429"),
        Object.assign(new Error("denied"), { status: 401, code: "ECONNRESET" }),
    ]) {
        wire.handshake = error;
        await run("S");
    }
    const opens = wire.opens;
    assert.equal(opens, 3);
    for (const events of [
        [created],
        [refused],
        [{ type: "response.completed", response: { id: "unknown" } }],
    ]) {
        wire.http = events;
        await cool(run);
    }
    wire.http = [created, completed];
    wire.status = 400;
    await cool(run);
    wire.status = 200;
    assert.equal(wire.opens, opens + 4);
    wire.onPost = () => { void session.abort(); };
    await cool(run);
    wire.onPost = () => {};
    await run("W");
    const other = await start("print");
    await cool(other.run);
    await other.run("W");
});

test("WS cooldown: accepted loss and protocol rejection do not renew an expired window", async t => {
    const { wire, start, cool } = await fixture(t);
    const { run } = await start("tui");
    await cool(run);
    t.mock.timers.tick(windowMs);
    wire.handshake = new Error("Unexpected server response: 401");
    await run("S");
    wire.handshake = undefined;
    wire.ws = "lost";
    await run("W");
    wire.ws = "refused";
    await run("W");
    wire.ws = "success";
    await run("W");
});

test("WS cooldown: only the live probe owns renewal or recovery", async t => {
    const { WsCooldown } = await import("../../mpep/responses-ws/cooldown.ts");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const state = new WsCooldown();
    const begin = () => state.begin("fixture", "model", "https://fixture.invalid/v1/responses", false);
    const old = begin();
    const initial = begin();
    initial.unavailable();
    initial.terminal("http", completed);
    initial.confirm(completed.response.id);
    t.mock.timers.tick(windowMs);
    const probe = begin();
    assert.ok(probe.probe && !probe.sse);
    assert.ok(begin().sse, "overlapping traffic cannot also probe");
    probe.unavailable();
    probe.release();
    t.mock.timers.tick(windowMs - 1);
    old.unavailable();
    old.terminal("http", completed);
    old.confirm(completed.response.id);
    assert.ok(begin().sse);
    t.mock.timers.tick(1);
    const recovery = begin();
    assert.ok(recovery.probe);
    recovery.terminal("websocket", completed);
    recovery.confirm(completed.response.id);
    probe.unavailable();
    const next = begin();
    assert.ok(!next.probe && !next.sse);
});
