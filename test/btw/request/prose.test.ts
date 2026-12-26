import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, normalize } from "node:path";
import test, { mock } from "node:test";
import { pathToFileURL } from "node:url";
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, type Frame } from "./offline.ts";

const question = "## Basic usage\n\nAuthorization: Bearer synthetic-key\npassword=example\nhttps://fake:pass@fixture.invalid";
const fragment = "Here is the basic usage";
const final = `${fragment} of the library.`;
const endpoint = "https://fixture.invalid/v1";

interface Post {
    model: string;
    input: { role?: string; content?: unknown }[];
    tool_choice?: string;
}

for (const host of ["bundle", "dist"]) {
    test(`BTW: ${host} sends verified prose verbatim in live and committed side requests`, async t => {
        // Pi's extension loader needs this test entry in addition to the isolated source tree.
        const probe = join(process.cwd(), "test/btw/request/prose-probe.ts");
        const source = fs.readFileSync(probe, "utf8");
        const { root, dir, state } = isolate(t);
        const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
        const entry = join(dist, host === "bundle" ? "bundle/index.js" : "index.js");
        const sdk: typeof import("@earendil-works/pi-coding-agent", { with: { "resolution-mode": "import" } }) =
            await import(pathToFileURL(entry).href);
        const ai = await import("@earendil-works/pi-ai");
        assert.equal(sdk.VERSION, "1.11.0");
        const bus = sdk.createEventBus();
        let capture: BtwCapture | undefined;
        bus.on("test:btw-capture", value => { capture = value as BtwCapture; });
        const read = fs.readFileSync;
        const reader = mock.method(fs, "readFileSync", (path: string, encoding?: BufferEncoding) => {
            if (typeof path === "string" && normalize(path) === probe) return encoding ? source : Buffer.from(source);
            return encoding ? read(path, encoding) : read(path);
        });
        syncBuiltinESMExports();
        const loaded = await sdk.discoverAndLoadExtensions([probe], dir, dir, bus).finally(() => {
            reader.mock.restore();
            syncBuiltinESMExports();
        });
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, 1);

        state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
        const runtime = await sdk.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), allowModelNetwork: false, refreshOnCreate: false,
        });
        t.after(() => {
            runtime.dispose();
            assert.equal(state.network, 0);
        });
        await runtime.setRuntimeApiKey("openai", "sk-synthetic-private");
        const model = runtime.getModel("openai", "gpt-5.4");
        assert.ok(model && model.baseUrl === endpoint);
        const manager = sdk.SessionManager.inMemory(dir);
        const settingsManager = sdk.SettingsManager.inMemory({
            compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        Object.assign(loader.getExtensions(), loaded);
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, model, modelRuntime: runtime, thinkingLevel: "off", tools: [],
            sessionManager: manager, settingsManager, resourceLoader: loader,
        });
        t.after(() => session.dispose());
        await session.bindExtensions({ mode: "print" });
        assert.ok(capture);

        const posts: Post[] = [];
        let finish: (() => void) | undefined;
        t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            const request = new Request(url, init);
            assert.equal(request.url, `${endpoint}/responses`);
            assert.equal(request.method, "POST");
            const post = await request.json() as Post;
            posts.push(post);
            const side = post.tool_choice === "none";
            return new Response(new ReadableStream({
                start(controller) {
                    const write = (frames: Frame[]) => {
                        for (const frame of frames) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
                    };
                    if (side) {
                        write(answer(`side_${posts.length}`, "Side answer").all);
                        return controller.close();
                    }
                    const [created, added, delta] = answer("main", fragment).start;
                    const [done] = answer("main", final).end;
                    const hidden = {
                        type: "reasoning", id: "rs_hidden", encrypted_content: "PRIVATE_CIPHER",
                        summary: [{ type: "summary_text", text: "PRIVATE_SUMMARY" }],
                    };
                    write([
                        created,
                        { type: "response.output_item.added", output_index: 0, item: hidden },
                        { type: "response.output_item.done", output_index: 0, item: hidden },
                        { ...added, output_index: 1 },
                        { ...delta, output_index: 1 },
                    ]);
                    finish = () => {
                        const response = { id: "main", status: "completed", output: [hidden, done.item] };
                        write([{ ...done, output_index: 1 }, { type: "response.completed", response }]);
                        controller.close();
                    };
                },
            }), { headers: { "content-type": "text/event-stream" } });
        });

        const visible = Promise.withResolvers<string>();
        const off = session.subscribe(event => {
            if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
                visible.resolve(event.assistantMessageEvent.delta);
            }
        });
        const ask = async (tail: string) => {
            const signal = new AbortController().signal;
            const lease = await capture!(signal);
            assert.ok(lease, `No verified ${host} sample for ${tail}`);
            try {
                const result = await lease.respond({ question: "Side question", history: [], signal, onDelta() {} });
                assert.deepEqual(result, { kind: "done", text: "Side answer" });
            } finally {
                lease.release();
            }
            const main = posts[0];
            const side = posts.at(-1)!;
            assert.equal(side.model, main.model);
            assert.equal(side.tool_choice, "none");
            assert.deepEqual(side.input.slice(0, -2), main.input);
            assert.deepEqual(side.input.at(-2)?.content, [{ type: "output_text", text: tail, annotations: [] }]);
            assert.doesNotMatch(JSON.stringify(side), /sk-synthetic-private|PRIVATE_|rs_hidden|msg_main|previous_response_id|Side answer/);
        };
        const main = session.prompt(question);
        try {
            assert.equal(await Promise.race([main, visible.promise]), fragment);
            assert.deepEqual(posts[0].input.at(-1)?.content, [{ type: "input_text", text: question }]);
            await ask(fragment);
        } finally {
            off();
            finish?.();
            await main;
        }
        const branch = JSON.stringify(manager.getBranch());
        assert.match(branch, /PRIVATE_CIPHER/);
        assert.match(branch, /PRIVATE_SUMMARY/);
        await ask(final);
        assert.equal(posts.length, 3);
        assert.equal(JSON.stringify(manager.getBranch()), branch);
        assert.doesNotMatch(branch, /Side question|Side answer/);

        // A different string is not authorized by the same completion witness.
        const leaf = manager.getLeafEntry();
        assert.ok(leaf?.type === "message" && leaf.message.role === "assistant");
        const text = leaf.message.content.find(block => block.type === "text");
        assert.ok(text);
        text.text = "Basic usage changed";
        assert.equal(await capture(new AbortController().signal), undefined);
    });
}
