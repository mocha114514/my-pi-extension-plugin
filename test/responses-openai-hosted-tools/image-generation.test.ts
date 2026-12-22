import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const loadImages = () => import("../../mpep/responses-openai-hosted-tools/image-generation/index.ts");
const loadPi = () => import("@earendil-works/pi-ai");
type Assistant = ReturnType<Awaited<ReturnType<typeof loadPi>>["fauxAssistantMessage"]>;

// Tiny offline fixtures. No file or ID from a real provider or Pi profile is needed.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const webp = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0L1 1"/></svg>').toString("base64");
const jpeg = Buffer.from([
    "ffd8", "ffe000104a46494600010100000100010000", "ffdb004300", "01".repeat(64),
    "ffc0000b080001000101011100", "ffc400140001", "00".repeat(16),
    "ffc400141001", "00".repeat(16), "ffda0008010100003f003fffd9",
].join(""), "hex").toString("base64");

const route = { api: "openai-responses" as const, provider: "offline", model: "model" };
const event = (data: unknown) => ({ ...route, type: "provider_stream_event" as const, data });
const created = (id: string) => ({ type: "response.created", response: { id } });
const completed = (id: string, ...output: unknown[]) => ({
    type: "response.completed", response: { id, status: "completed", output },
});
const image = (id: string, result: string | null = png) => ({
    type: "image_generation_call", id, status: "completed", result, revised_prompt: "private prompt",
});
const done = (item: unknown, index = 0) => ({ type: "response.output_item.done", output_index: index, item });

function context(file?: string) {
    return {
        sessionManager: { getSessionId: () => "../same:unsafe", getSessionFile: () => file },
        signal: new AbortController().signal,
    };
}

async function fixture(t: TestContext) {
    const parent = join(process.cwd(), "vb-test", "img-feedback");
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, "image-generation-"));
    const agent = join(root, "测试 (profile) #1");
    // Keep Pi's provider availability checks off the network and away from
    // ambient credentials, user profiles and cloud application-default files.
    const prior = process.env;
    process.env = {
        HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", OPENAI_API_KEY: "offline-fixture",
        PATH: prior.PATH, SystemRoot: prior.SystemRoot,
    };
    t.after(() => {
        process.env = prior;
        rmSync(root, { recursive: true, force: true });
    });
    const { getCacheDir } = await import("../../mpep/shared/paths.ts");
    const cache = join(agent, "mpep-cache");
    assert.equal(getCacheDir(), cache);
    const { ImageGenerationCollector, restoreImageGeneration } = await loadImages();
    const pi = await loadPi();
    const images = new ImageGenerationCollector();
    const ctx = context(join(root, "session.jsonl"));
    const answer = (responseId: string): Assistant => ({ ...pi.fauxAssistantMessage([], { responseId }), ...route });
    return { root, agent, cache, ctx, images, answer, pi, restoreImageGeneration };
}

function paths(message: Assistant | undefined): string[] {
    assert.ok(message);
    const block = message.content.at(-1);
    assert.ok(block?.type === "text");
    assert.equal(block.textSignature, undefined);
    assert.ok(!block.text.includes("!["));
    return block.text.split("\n\n").map(line => {
        const href = /^\[([^\]]+)\]\(<(file:[^>]+)>\)$/.exec(line);
        assert.ok(href);
        const path = fileURLToPath(href[2]);
        assert.ok(isAbsolute(path));
        assert.equal(href[1], basename(path));
        return path;
    });
}

test("Pi Responses stream: previews are ignored, image-only replies publish each final call once", async t => {
    const { cache, ctx, images, pi, restoreImageGeneration } = await fixture(t);
    const { processResponsesStream } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
    const { transformPathMarkdown, toMarkdownLink } = await import("../../mpep/path-links/paths.ts");
    const message = { ...pi.fauxAssistantMessage([], { stopReason: "pending" }), ...route };
    const item = image("ig_1");
    const terminal = completed("resp", item, image("ig_2", null), image("ig_3"));
    const raw = [
        created("resp"),
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "generating" } },
        { type: "response.image_generation_call.partial_image", item_id: item.id, partial_image_b64: gif },
        { type: "response.image_generation_call.completed", item_id: item.id, output_index: 0 },
        done(image("ig_2", webp), 1), done(item), done(item), terminal, terminal,
    ];
    const snapshot = structuredClone(raw);
    // Use the installed Pi parser, without building a client or opening a network connection.
    async function* events() { yield* raw; }
    await processResponsesStream(
        events() as unknown as Parameters<typeof processResponsesStream>[0],
        message, pi.createAssistantMessageEventStream(),
        {
            api: route.api, id: route.model, provider: route.provider, name: "offline", baseUrl: "https://example.invalid",
            reasoning: false, input: ["text"], contextWindow: 4096, maxTokens: 1024,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        { onProviderStreamEvent: data => images.observe(event(data), ctx) },
    );
    assert.deepEqual(raw, snapshot);
    assert.equal(message.responseId, "resp");
    assert.equal(message.stopReason, "stop");
    assert.deepEqual(message.content, []);
    assert.ok(!existsSync(cache));

    const { message: displayed, failed } = await images.apply(message, ctx);
    assert.equal(failed, 0);
    assert.ok(displayed);
    const files = paths(displayed);
    assert.deepEqual(files.map(path => readFileSync(path).toString("base64")), [png, webp, png]);
    assert.equal(new Set(files).size, 3);
    assert.equal(displayed.content.length, 1);
    const links = files.map(path => toMarkdownLink(path, "regular")).join("\n\n");
    assert.deepEqual(displayed.content[0], { type: "text", text: links, mpepImageGeneration: { version: 1 } });
    assert.equal(transformPathMarkdown(links), links);
    assert.deepEqual(restoreImageGeneration(JSON.parse(JSON.stringify(displayed))), message);
    assert.equal(restoreImageGeneration(message), message);
    images.observe(event(terminal), ctx);
    assert.deepEqual(await images.apply(message, ctx), { failed: 0 });
    images.clear();
    assert.equal(readdirSync(dirname(files[0])).length, 3);
});

test("generated links coexist with signed citations, reasoning and tool calls", async t => {
    const { ctx, images, answer, pi, restoreImageGeneration } = await fixture(t);
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    const citations = new CitationCollector();
    const message = answer("resp");
    message.stopReason = "toolUse";
    const textSignature = JSON.stringify({ v: 1, id: "msg", phase: "commentary" });
    message.content = [
        { type: "thinking", thinking: "reason", thinkingSignature: "opaque" },
        { type: "text", text: "See docs", textSignature },
        pi.fauxToolCall("lookup", {}),
    ];
    const data = completed("resp", {
        type: "message", id: "msg", content: [{
            type: "output_text", text: "See docs",
            annotations: [{ type: "url_citation", url: "https://example.test/docs", text: "docs", start_index: 4, end_index: 8 }],
        }],
    }, image("ig"));
    citations.observe(data);
    images.observe(event(data), ctx);
    const cited = citations.apply(message);
    assert.ok(cited);
    const { message: displayed } = await images.apply(cited, ctx);
    assert.ok(displayed);
    assert.equal(displayed.content[1], cited.content[1]);
    assert.match(JSON.stringify(cited), /https:\/\/example\.test\/docs/);
    assert.deepEqual(restoreImageGeneration(structuredClone(displayed)), cited);
    assert.equal(displayed.content.length, 4);
    assert.equal(cited.content.length, 3);
    for (const sensitive of [png, "private prompt", "image_generation_call"]) {
        assert.ok(!JSON.stringify(displayed).includes(sensitive));
    }
});

test("only complete, recognized bytes are written; bad items never obscure successful siblings", async t => {
    const { ctx, images, answer } = await fixture(t);
    const unsafeSvg = Buffer.from('<svg onload="alert(1)"><script/></svg>').toString("base64");
    images.observe(event(completed("resp",
        { ...image("../../escape", jpeg), output_format: "../../../png" }, image("b", gif), image("c", svg),
        image("invalid", png + "!"), image("truncated", png.slice(0, -8)), image("null", null),
        image("xml", unsafeSvg), { ...image("failed"), status: "failed", error: { message: png } },
        { ...image("preview"), status: "generating" }, { type: "message", id: "other", result: png },
    )), ctx);
    const result = await images.apply(answer("resp"), ctx);
    assert.equal(result.failed, 5);
    const files = paths(result.message);
    assert.deepEqual(result.savedPaths, files);
    assert.deepEqual(files.map(path => extname(path)), [".jpeg", ".gif", ".svg"]);
    assert.deepEqual(files.map(path => readFileSync(path).toString("base64")), [jpeg, gif, svg]);
    assert.equal(readdirSync(dirname(files[0])).length, 3);
    assert.ok(!JSON.stringify(result).includes(png));
});

test("interleaved response IDs, signals and physical routes never share an image", async t => {
    const { ctx, images, answer } = await fixture(t);
    const other = { ...ctx, signal: new AbortController().signal };
    images.observe(event(created("one")), ctx);
    images.observe(event(created("two")), ctx);
    images.observe(event(done(image("a", png))), ctx);
    images.observe(event(done(image("b", webp))), ctx);
    images.observe(event(completed("two", image("b", null))), ctx);
    images.observe(event(done(image("b", webp))), ctx);
    images.observe(event(completed("one", image("a", null))), ctx);
    images.observe(event(completed("one", image("a", jpeg))), other);
    images.observe({ ...event(completed("one", image("a", gif))), model: "other" }, ctx);
    assert.deepEqual(await images.apply({ ...answer("one"), provider: "unknown" }, ctx), { failed: 0 });
    assert.deepEqual(await images.apply({ ...answer("one"), responseId: undefined }, ctx), { failed: 0 });
    const replies = await Promise.all([
        images.apply(answer("two"), ctx), images.apply(answer("one"), ctx), images.apply(answer("one"), other),
        images.apply({ ...answer("one"), model: "other" }, ctx),
    ]);
    const bytes = replies.map(({ message }) => {
        const files = paths(message);
        assert.equal(files.length, 1);
        return readFileSync(files[0]).toString("base64");
    });
    assert.deepEqual(bytes, [webp, png, jpeg, gif]);
});

test("persistent files resume in place; same-ID and ephemeral sessions stay separate", async t => {
    const { root, cache, ctx, images, answer } = await fixture(t);
    async function save(owner: typeof ctx) {
        images.observe(event(created("resp")), owner);
        images.observe(event(done(image("ig"))), owner);
        images.observe(event(completed("resp")), owner);
        const [file] = paths((await images.apply(answer("resp"), owner)).message);
        images.clear();
        return file;
    }
    const first = await save(ctx);
    const session = join(root, "session.jsonl");
    writeFileSync(session, "");
    const second = await save(context(session));
    const other = await save(context(join(root, "other.jsonl")));
    assert.notEqual(first, second);
    assert.equal(dirname(first), dirname(second));
    assert.notEqual(dirname(first), dirname(other));
    assert.equal(readFileSync(first).toString("base64"), png);
    assert.equal(basename(dirname(first)), "images");
    assert.equal(dirname(dirname(dirname(first))), join(cache, "responses-openai-hosted-tools", "sessions"));
    const ephemeral = context();
    const temp = await save(ephemeral);
    assert.equal(dirname(temp), dirname(await save(ephemeral)));
    assert.notEqual(dirname(temp), dirname(await save(context())));
    assert.notEqual(dirname(temp), dirname(first));
});

test("failed, cancelled, preview-only and switched sessions publish nothing and create no cache", async t => {
    const { cache, root, ctx, images, answer } = await fixture(t);
    images.observe(event({ type: "response.image_generation_call.partial_image", partial_image_b64: png }), ctx);
    images.observe(event({ type: "response.image_generation_call.completed", result: png }), ctx);
    assert.deepEqual(await images.apply(answer("preview"), ctx), { failed: 0 });
    for (const stopReason of ["aborted", "error", "length"] as const) {
        images.observe(event(completed(stopReason, image("ig"))), ctx);
        assert.deepEqual(await images.apply({ ...answer(stopReason), stopReason }, ctx), { failed: 0 });
        assert.deepEqual(await images.apply(answer(stopReason), ctx), { failed: 0 });
    }
    images.observe(event(created("bad")), ctx);
    images.observe(event(done(image("ig"))), ctx);
    images.observe(event({ type: "response.failed", response: { id: "bad" } }), ctx);
    assert.deepEqual(await images.apply(answer("bad"), ctx), { failed: 0 });
    const controller = new AbortController();
    const run = { ...ctx, signal: controller.signal };
    images.observe(event(completed("abort", image("ig"))), run);
    controller.abort();
    assert.deepEqual(await images.apply(answer("abort"), run), { failed: 0 });
    images.observe(event(completed("old", image("ig"))), ctx);
    ctx.sessionManager.getSessionFile = () => join(root, "new.jsonl");
    assert.deepEqual(await images.apply(answer("old"), ctx), { failed: 0 });
    images.observe(event(completed("clear", image("ig"))), ctx);
    images.clear();
    assert.deepEqual(await images.apply(answer("clear"), ctx), { failed: 0 });
    assert.ok(!existsSync(cache));
});

test("reset while storage is awaiting directory creation invalidates a pending publication", async t => {
    const { cache, ctx, images, answer } = await fixture(t);
    images.observe(event(completed("resp", image("ig"))), ctx);
    const pending = images.apply(answer("resp"), ctx);
    images.clear();
    assert.deepEqual(await pending, { failed: 0 });
    if (existsSync(cache)) {
        const files = readdirSync(cache, { recursive: true, withFileTypes: true });
        assert.ok(files.every(file => file.isDirectory()));
    }
});

test("redirected cache subdirectories fail closed without leaking bytes, paths or filesystem errors", async t => {
    const { root, cache, ctx, images, answer } = await fixture(t);
    const outside = join(root, "outside");
    mkdirSync(outside);
    mkdirSync(cache, { recursive: true });
    symlinkSync(outside, join(cache, "responses-openai-hosted-tools"), process.platform === "win32" ? "junction" : "dir");
    images.observe(event(completed("resp", image("ig"))), ctx);
    assert.deepEqual(await images.apply(answer("resp"), ctx), { failed: 1 });
    assert.deepEqual(readdirSync(outside), []);
});

interface Reply {
    output?: unknown[];
    tool?: boolean;
    queue?: string;
}

/** Exercise the real Pi session, extension chain, turn boundaries and request
 * projection. Only the provider stream and local fixture tool are synthetic. */
async function offlineSession(t: TestContext, replies: Reply[]) {
    const { root, agent, pi } = await fixture(t);
    const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
    const sdk = await import("@earendil-works/pi-coding-agent");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const { Type } = await import("typebox");
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new pi.InMemoryCredentialStore(), modelsStore: new pi.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    const model = modelRuntime.getModels("openai").find(candidate => candidate.api === route.api);
    assert.ok(model);
    mkdirSync(agent, { recursive: true });
    const models = [{ id: model.id, "openai-hosted-tools": { image_generation: true } }];
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { openai: { models } } }), { flag: "wx" });
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: root, agentDir: agent, settingsManager,
        noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
        extensionFactories: [
            api => {
                api.on("turn_end", event => ({
                    entries: [...event.entries, { type: "custom", customType: "prior-extension" }],
                }));
            },
            hosted,
        ],
    });
    await resourceLoader.reload();
    const manager = sdk.SessionManager.inMemory(root);
    const { session } = await sdk.createAgentSession({
        cwd: root, agentDir: agent, modelRuntime, model, sessionManager: manager, settingsManager, resourceLoader,
        tools: ["fixture"],
        customTools: [{
            name: "fixture", label: "Fixture", description: "Offline test", parameters: Type.Object({}),
            async execute() { return { content: [{ type: "text", text: "tool completed" }], details: {} }; },
        }],
    });
    t.after(() => {
        session.dispose();
        assert.equal(network.mock.callCount(), 0);
    });
    await session.bindExtensions({ mode: "print", onError: error => assert.fail(error.error) });
    const requests: Message[][] = [];
    session.agent.streamFunction = async (physical, context, options) => {
        const index = requests.length;
        requests.push(structuredClone(context.messages));
        // An unexpected extra request terminates normally so that a regression
        // fails the count assertion instead of endlessly generating more images.
        const reply = replies[index];
        const responseId = `resp_${index}`;
        const stream = pi.createAssistantMessageEventStream();
        const message = {
            ...pi.fauxAssistantMessage(reply?.output ? [] : "done", { responseId, stopReason: "pending" }),
            api: physical.api, provider: physical.provider, model: physical.id,
        };
        stream.push({ type: "start", partial: message });
        if (reply?.queue) await session.followUp(reply.queue);
        const raw = completed(responseId, ...(reply?.output ?? []));
        await options?.onProviderStreamEvent?.(raw, physical);
        await options?.onProviderStreamEvent?.(raw, physical);
        if (reply?.tool) message.content.push(pi.fauxToolCall("fixture", {}));
        message.stopReason = reply?.tool ? "toolUse" : "stop";
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
        return stream;
    };
    const receipts = () => manager.getBranch().filter(entry => entry.type === "custom_message" &&
        entry.customType === "mpep-image-generation-result");
    return { session, manager, requests, receipts };
}

test("Pi feedback: one receipt per successful batch but only one automatic continuation", async t => {
    const { session, manager, requests, receipts } = await offlineSession(t, [
        { output: [image("one"), image("invalid", "bad"), image("two", webp)] },
        { output: [image("fresh")] },
        { output: [image("failed", null)] },
    ]);
    await session.prompt("initial");
    assert.equal(requests.length, 2);
    const answers = session.messages.filter(message => message.role === "assistant");
    const files = paths(answers[0]);
    assert.deepEqual(files.map(path => readFileSync(path).toString("base64")), [png, webp]);
    const fresh = paths(answers[1]);
    assert.equal(fresh.length, 1, "The guard must not disable saving on the feedback turn");
    const receipt = receipts();
    assert.equal(receipt.length, 2);
    assert.ok(receipt[1].type === "custom_message" && receipt[1].display === false);
    assert.equal(receipt[1].content, `Image generation succeeded. Saved locally:\n${fresh[0]}`);
    assert.ok(receipt[0].type === "custom_message" && receipt[0].display === false);
    const content = ["Image generation succeeded. Saved locally:", ...files].join("\n");
    assert.equal(receipt[0].content, content);
    const input = requests[1].at(-1);
    assert.ok(input?.role === "user"); // Pi's native conversion of the custom entry.
    assert.deepEqual(input.content, [{ type: "text", text: content }]);
    const previous = requests[1].find(message => message.role === "assistant");
    assert.deepEqual(previous?.content, []);
    for (const excluded of ["mpepImageGeneration", "file:///", "private prompt", png, webp]) {
        assert.ok(!JSON.stringify(requests[1]).includes(excluded));
    }
    assert.equal(manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "prior-extension").length, 2);
    await session.prompt("all failed");
    assert.equal(requests.length, 3);
    assert.equal(receipts().length, 2);
});

test("Pi feedback: a later batch reaches the ordinary tool continuation without a second wake-up", async t => {
    const { session, requests, receipts } = await offlineSession(t, [
        { output: [image("first")] },
        { output: [image("second", webp)], tool: true },
        {},
    ]);
    await session.prompt("generate and use tool");
    assert.equal(requests.length, 3);
    assert.equal(receipts().length, 2);
    const answers = session.messages.filter(message => message.role === "assistant");
    const [second] = paths(answers[1]);
    assert.equal(readFileSync(second).toString("base64"), webp);
    const tool = requests[2].at(-2);
    assert.ok(tool?.role === "toolResult" && !tool.isError);
    const receipt = requests[2].at(-1);
    assert.ok(receipt?.role === "user");
    assert.deepEqual(receipt.content, [
        { type: "text", text: `Image generation succeeded. Saved locally:\n${second}` },
    ]);
});

test("Pi feedback: share natural tool and queued turns, then rearm on delivered user input", async t => {
    const { session, requests, receipts } = await offlineSession(t, [
        { output: [image("with_tool")], tool: true }, {},
        { output: [image("before_queue")], queue: "new request" },
        { output: [image("after_queue")] }, {},
    ]);
    await session.prompt("use tool");
    assert.equal(requests.length, 2);
    const tool = requests[1].at(-2);
    assert.ok(tool?.role === "toolResult" && !tool.isError);
    assert.equal(requests[1].at(-1)?.role, "user");
    assert.equal(receipts().length, 1);
    await session.prompt("queue");
    assert.equal(requests.length, 5);
    assert.equal(receipts().length, 3);
    const queued = requests[3].at(-1);
    assert.ok(queued?.role === "user");
    assert.deepEqual(queued.content, [{ type: "text", text: "new request" }]);
    assert.equal(requests[4].at(-1)?.role, "user");
});

test("feedback is bound to a live successful turn, not a replay, retry, or switched session", async t => {
    const { root, ctx, answer } = await fixture(t);
    const { ImageFeedback } = await import("../../mpep/responses-openai-hosted-tools/image-generation/feedback.ts");
    const feedback = new ImageFeedback();
    const message = answer("resp");
    const files = [join(root, "test.png")];
    const boundary: TurnEndEvent = {
        type: "turn_end", turnIndex: 0, message, messageEntryId: "entry", toolResults: [], toolResultEntryIds: [],
        outcome: "completed", continue: true, entries: [{ type: "custom", customType: "earlier" }],
        context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
    };
    assert.equal(feedback.finish(boundary, ctx), undefined);
    for (const outcome of ["aborted", "error"] as const) {
        feedback.stage(message, files, ctx);
        assert.equal(feedback.finish({ ...boundary, outcome }, ctx), undefined);
        assert.equal(feedback.finish(boundary, ctx), undefined);
    }
    const controller = new AbortController();
    const cancelled = { ...ctx, signal: controller.signal };
    feedback.stage(message, files, cancelled);
    controller.abort();
    assert.equal(feedback.finish(boundary, cancelled), undefined);
    feedback.stage(message, files, ctx);
    ctx.sessionManager.getSessionFile = () => join(root, "switched.jsonl");
    assert.equal(feedback.finish(boundary, ctx), undefined);
    feedback.stage(message, files, ctx);
    assert.equal(feedback.finish({ ...boundary, message: answer("other") }, ctx), undefined);
    assert.equal(feedback.finish(boundary, { ...ctx, signal: new AbortController().signal }), undefined);
    const first = feedback.finish(boundary, ctx);
    assert.equal(first?.continue, true);
    assert.equal(first?.entries?.[0], boundary.entries[0]);
    assert.equal(first?.entries?.length, 2);
    assert.equal(feedback.finish(boundary, ctx), undefined);
    feedback.endRun(ctx);
    const retry = { ...ctx, signal: new AbortController().signal };
    const next = answer("fresh-id");
    feedback.stage(next, files, retry);
    const later = { ...boundary, message: next };
    assert.equal(feedback.finish(later, retry), undefined);

    // A new write can still be reported. Omit `continue` rather than returning
    // false: Pi retains the earlier extension's true decision in this case.
    const fresh = join(root, "next.png");
    feedback.stage(next, [...files, fresh, fresh], retry);
    feedback.stage(message, files, retry);
    const second = feedback.finish(later, retry);
    assert.equal(second?.continue, undefined);
    assert.equal(second?.entries?.[0], boundary.entries[0]);
    const receipt = second?.entries?.[1];
    assert.ok(receipt?.type === "custom_message");
    assert.equal(receipt.content, `Image generation succeeded. Saved locally:\n${fresh}`);
    assert.equal(feedback.finish(later, retry), undefined);
});
