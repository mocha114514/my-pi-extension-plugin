import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ModelsSimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type {
    AgentSession, CreateAgentSessionRuntimeFactory, ExtensionUIContext,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

class Socket extends EventEmitter {
    readonly platformSocket = this;
    readyState = 0;
    sends = 0;
    observed = false;

    open() {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.emit("open");
    }

    send(data: string) {
        assert.equal(JSON.parse(data).type, "response.create");
        this.observed = Object.hasOwn(this, "send");
        this.sends++;
        this.emit("message", JSON.stringify({ type: "response.created", response: { id: "resp" } }), false);
    }

    complete() {
        if (this.readyState !== 1) return;
        this.emit("message", JSON.stringify({
            type: "response.completed", response: { id: "resp", status: "completed", output: [] },
        }), false);
    }

    close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close", code, "");
    }

    terminate() { this.close(1006); }
}

async function request(options: StreamOptions) {
    assert.ok(options.fetch, "expected a WS route");
    const response = await options.fetch("https://fixture.invalid/v1/responses", {
        method: "POST", body: JSON.stringify({ stream: true, input: "fixture" }),
    });
    assert.equal(response.headers.get("x-mpep-transport"), "websocket");
    return response;
}

async function fixture(t: TestContext) {
    const previous = process.env;
    const dir = join(process.cwd(), "vb-test", `ws-rebind-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    const http = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP fallback"));
    const sessions = new Set<AgentSession>();
    const errors: string[] = [];
    t.after(async () => {
        for (const session of sessions) session.dispose();
        process.env = previous;
        await rm(dir, { recursive: true, force: true });
        assert.equal(http.mock.callCount(), 0);
        assert.deepEqual(errors, []);
    });

    const sdk = await import("@earendil-works/pi-coding-agent");
    assert.equal(sdk.getAgentDir(), dir);
    const ai = await import("@earendil-works/pi-ai");
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
    const sockets: Socket[] = [];
    const transport = { autoOpen: true, connecting: Promise.withResolvers<Socket>() };
    t.mock.method(ResponsesWS.prototype as unknown as { _createSocket(): Socket }, "_createSocket", () => {
        const socket = new Socket();
        sockets.push(socket);
        transport.connecting.resolve(socket);
        if (transport.autoOpen) queueMicrotask(() => socket.open());
        return socket;
    });

    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    t.after(() => runtime.dispose());
    const original = Reflect.get(runtime, "prepareRequest");
    const model = runtime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(model);
    await runtime.setRuntimeApiKey(model.provider, "offline-openai");
    const provider = runtime.getProvider(model.provider);
    assert.ok(provider);

    // Hold the actual agent signal through the test action. Only the composed
    // provider is simulated; Pi prepares the request and dispatches all events.
    let next: ((options: StreamOptions) => Promise<void>) | undefined;
    let last: StreamOptions;
    const routes = new WeakMap<StreamOptions, object>();
    const respond: typeof provider.streamSimple = (physical, _context, options) => {
        const stream = ai.createAssistantMessageEventStream();
        const message = {
            ...ai.fauxAssistantMessage("done"), api: physical.api, provider: physical.provider, model: physical.id,
        };
        last = options ?? {};
        routes.set(last, physical);
        const pending = next;
        next = undefined;
        const finish = () => {
            stream.push({ type: "done", reason: "stop", message });
            stream.end();
        };
        if (pending) void pending(last).then(finish);
        else finish();
        return stream;
    };
    t.mock.method(provider, "streamSimple", respond);

    async function turn(session: AgentSession, action: (options: StreamOptions) => Promise<void>) {
        let failure: unknown;
        next = options => action(options).catch(error => { failure = error; });
        await session.prompt("synthetic");
        assert.equal(next, undefined, "prompt did not reach the provider");
        if (failure) throw failure;
    }

    const route = async (options: ModelsSimpleStreamOptions) => {
        const result = await runtime.streamSimple(model, { messages: [] }, options).result();
        assert.equal(result.stopReason, "stop", result.errorMessage ?? "Unexpected mock result");
        return !!last.fetch;
    };
    // Suspend a real prepareRequest after the dispatcher snapshots its layers.
    const prepare = async (signal?: AbortSignal) => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const prepared = route({
            signal,
            transformHeaders: async headers => {
                entered.resolve();
                await release.promise;
                return headers;
            },
        });
        await entered.promise;
        return () => {
            release.resolve();
            return prepared;
        };
    };
    const rules = (enabled: boolean) => writeFile(join(dir, "models.json"), JSON.stringify({
        providers: { openai: { models: [{ id: model.id, ws: enabled }] } },
    }));
    const create: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
        const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
        const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        // Fresh inline factory on reload, without disk discovery or MCP startup.
        resourceLoader.reload = async () => {
            const loaded = resourceLoader.getExtensions();
            loaded.runtime = sdk.createExtensionRuntime();
            loaded.extensions = [await loadExtensionFromFactory(ws, dir, sdk.createEventBus(), loaded.runtime)];
        };
        await resourceLoader.reload();
        const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader, modelRuntime: runtime, diagnostics: [] };
        const result = await sdk.createAgentSession({ ...services, model, noTools: "all", sessionManager, sessionStartEvent });
        sessions.add(result.session);
        return { ...result, services, diagnostics: [] };
    };
    const bind = (session: AgentSession) => session.bindExtensions({
        mode: "tui", uiContext: { notify: (text: string) => errors.push(text) } as unknown as ExtensionUIContext,
        onError: event => errors.push(event.error),
    });
    const host = async (enabled = true) => {
        await rules(enabled);
        const sessionManager = sdk.SessionManager.inMemory(dir, { id: "same" });
        const initial = await create({ cwd: dir, agentDir: dir, sessionManager });
        const owner = new sdk.AgentSessionRuntime(initial.session, initial.services, create);
        owner.setBeforeSessionInvalidate(() => sessions.delete(owner.session));
        owner.setRebindSession(bind);
        await bind(owner.session);
        return owner;
    };
    const dispose = (session: AgentSession) => {
        sessions.delete(session);
        session.dispose();
    };
    const detached = () => Reflect.get(runtime, "prepareRequest") === original;
    return { host, bind, turn, route, prepare, rules, dispose, detached, sockets, transport, routes };
}

test("WS rebind: an acknowledged request finishes once across same-runner UI changes", async t => {
    const h = await fixture(t);
    const { session } = await h.host();
    const runner = session.extensionRunner;
    await h.turn(session, async options => {
        const response = await request(options);
        const [socket] = h.sockets;
        const body = response.text().catch((error: Error) => error.message);
        await h.bind(session);
        assert.equal(session.extensionRunner, runner);
        socket.complete();
        const text = await body;
        t.diagnostic(`state=${socket.readyState}, creates=${socket.sends}, terminal=${text.includes("response.completed")}`);
        assert.match(text, /response\.completed/);
        await assert.rejects((await request(options)).text(), /resubmission was suppressed/);
        assert.equal(socket.sends, 1);
        assert.equal(socket.observed, false, "an unobserved send must not be wrapped");
        assert.equal(h.sockets.length, 1);
    });
    h.dispose(session);
    assert.equal(h.sockets[0].readyState, 3);
    assert.ok(h.detached());
});

test("WS receipt: equal requests in same-name sessions cannot cross owners or survive a runner replacement", async t => {
    const h = await fixture(t);
    const { expectResponsesAttempt, wireDigest } = await import("../../mpep/shared/responses-observation.ts");
    const a = (await h.host()).session;
    const b = (await h.host()).session;
    const url = "https://fixture.invalid/v1/responses";
    const body = JSON.stringify({ stream: true, input: "fixture" });
    async function observe(owner: AgentSession, options: StreamOptions) {
        const { modelRegistry: registry, sessionManager: manager } = owner.extensionRunner.createContext();
        const header = manager.getHeader();
        const model = h.routes.get(options);
        const { signal, fetch } = options;
        assert.ok(model && signal && fetch && header);
        const init = { method: "POST", body };
        const receipt = expectResponsesAttempt({ registry, manager, header, model, signal }, fetch, init, url, body);
        const response = await fetch(url, init);
        const socket = h.sockets.at(-1)!;
        socket.complete();
        assert.match(await response.text(), /response\.completed/);
        return receipt;
    }
    await h.turn(a, async options => {
        const foreign = await observe(b, options);
        assert.equal(foreign.confirmed, undefined);
        assert.equal(h.sockets[0].observed, false);
    });
    let current: (() => boolean) | undefined;
    await h.turn(a, async options => {
        await h.bind(a);
        const own = await observe(a, options);
        assert.deepEqual(own.confirmed, {
            id: "resp", transport: "websocket",
            written: wireDigest(JSON.stringify({ input: "fixture", type: "response.create" })),
        });
        current = own.current;
    });
    assert.ok(current?.());
    assert.equal(h.sockets.length, 1);
    assert.equal(h.sockets[0].sends, 2);
    assert.equal(h.sockets[0].observed, true);
    assert.equal(Object.hasOwn(h.sockets[0], "send"), false);
    h.dispose(b);
    assert.ok(current?.());
    await a.reload();
    assert.equal(current?.(), false);
    assert.equal(h.sockets[0].readyState, 3);
});

test("WS rebind: a pending handshake is not converted into an HTTP retry", async t => {
    const h = await fixture(t);
    const { session } = await h.host();
    h.transport.autoOpen = false;
    await h.turn(session, async options => {
        const pending = request(options).then(response => response.text()).catch((error: Error) => error.message);
        const socket = await h.transport.connecting.promise;
        await h.bind(session);
        socket.once("message", () => queueMicrotask(() => socket.complete()));
        socket.open();
        assert.match(await pending, /response\.completed/);
        assert.equal(socket.sends, 1);
    });
});

test("WS rebind: same-name SDK owners stay distinct through request preparation and disposal", async t => {
    const h = await fixture(t);
    const disabled = await h.host(false);
    const enabled = await h.host();
    let retired: AbortSignal | undefined;
    await h.turn(disabled.session, async other => {
        assert.equal(other.fetch, undefined);
        await h.turn(enabled.session, async current => {
            assert.ok(current.signal && other.signal && current.signal !== other.signal);
            retired = current.signal;
            const resume = await h.prepare(current.signal);
            await h.bind(enabled.session);
            assert.ok(await resume(), "a prepared request lost its WS layer");
            assert.equal(await h.route({ signal: other.signal }), false);
            assert.equal(await h.route({ sessionId: "same" }), false);
            assert.equal(await h.route({ signal: current.signal, transport: "sse" }), false);
            assert.equal(await h.route({ signal: current.signal }), true);
        });
    });
    assert.ok(retired);
    assert.equal(await h.route({ signal: retired }), false, "agent_end must retire a rebound signal");
    await h.turn(enabled.session, async options => {
        const response = await request(options);
        h.dispose(disabled.session);
        const [socket] = h.sockets;
        assert.equal(socket.readyState, 1);
        socket.complete();
        assert.match(await response.text(), /response\.completed/);
    });
    assert.equal(await h.route({ sessionId: "same" }), false);
    h.dispose(enabled.session);
    assert.ok(h.detached());
});

async function park(h: Awaited<ReturnType<typeof fixture>>, session: AgentSession) {
    await h.turn(session, async options => {
        const response = await request(options);
        h.sockets.at(-1)!.complete();
        assert.match(await response.text(), /response\.completed/);
    });
    const socket = h.sockets.at(-1)!;
    assert.equal(socket.readyState, 1);
    return socket;
}

test("WS rebind: tree navigation keeps the runner, but newSession retires the old socket and callback", async t => {
    const h = await fixture(t);
    const owner = await h.host();
    const { session } = owner;
    const runner = session.extensionRunner;
    const anchor = session.sessionManager.appendCustomEntry("anchor", {});
    const old = await park(h, session);
    assert.equal((await session.navigateTree(anchor)).cancelled, false);
    assert.equal(session.sessionManager.getLeafId(), anchor);
    await h.bind(session);
    assert.equal(session.extensionRunner, runner);
    assert.equal(old.readyState, 1);

    const resume = await h.prepare();
    await owner.newSession();
    assert.notEqual(owner.session.sessionManager, session.sessionManager);
    assert.notEqual(owner.session.extensionRunner, runner);
    assert.equal(old.readyState, 3);
    const fresh = await park(h, owner.session);
    assert.equal(await resume(), false, "an old request cannot inherit the new session's layer");
    assert.equal(fresh.readyState, 1);
    h.dispose(owner.session);
    assert.equal(fresh.readyState, 3);
    assert.ok(h.detached());
});

test("WS rebind: reload changes runner even for the same manager and ID; late callbacks stay retired", async t => {
    const h = await fixture(t);
    const { session } = await h.host();
    const runner = session.extensionRunner;
    const old = await park(h, session);
    await h.bind(session);
    const resume = await h.prepare();
    await session.reload();
    assert.notEqual(session.extensionRunner, runner);
    assert.equal(old.readyState, 3);
    const fresh = await park(h, session);
    assert.equal(await resume(), false);
    assert.equal(fresh.readyState, 1);
    await h.rules(false);
    await session.reload();
    assert.equal(fresh.readyState, 3);
    await h.turn(session, async options => { assert.equal(options.fetch, undefined); });
    assert.ok(h.detached());
});

test("WS rebind: replacing an in-memory log in place is not an identical binding", async t => {
    const h = await fixture(t);
    const { session } = await h.host();
    const old = await park(h, session);
    const manager = session.sessionManager;
    const header = manager.getHeader();
    manager.newSession({ id: manager.getSessionId() });
    assert.notEqual(manager.getHeader(), header);
    await h.rules(false);
    await h.bind(session);
    assert.equal(old.readyState, 3);
    assert.ok(h.detached());
});
