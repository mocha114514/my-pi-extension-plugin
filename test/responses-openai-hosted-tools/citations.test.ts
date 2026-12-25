import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { MpepWebSearchTextContent } from "../../mpep/responses-openai-hosted-tools/citations.ts" with { "resolution-mode": "import" };

test("citations: store the source once and restore both current and legacy v1 records", async t => {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    const { project } = await projection();
    const prefix = "First part. ";
    const text = "[1] ".repeat(80).padEnd(32768, "x");
    const annotations = Array.from({ length: 80 }, (_, i) => ({
        type: "url_citation", url: `https://fixture.invalid/${i}`, start_index: i * 4, end_index: i * 4 + 3,
    }));
    const collector = new CitationCollector();
    collector.observe({
        type: "response.output_item.done", item: {
            type: "message", id: "msg", content: [
                { type: "output_text", text: prefix, annotations: [] },
                { type: "output_text", text, annotations },
            ],
        },
    });
    const source = fauxAssistantMessage([{ type: "text", text: prefix + text, textSignature: "msg" }]);
    const displayed = collector.apply(source);
    assert.ok(displayed);
    const block = displayed.content[0] as MpepWebSearchTextContent;
    const metadata = block.mpepWebSearch;
    assert.ok(metadata);
    assert.equal(metadata.sourceText, prefix + text);
    assert.equal(metadata.citations.length, annotations.length);
    for (const [i, citation] of metadata.citations.entries()) {
        assert.equal(citation.partIndex, 1);
        assert.equal(citation.rawStartIndex, i * 4);
        assert.equal(citation.startIndex, prefix.length + i * 4);
        assert.equal(metadata.sourceText.slice(citation.startIndex, citation.endIndex), "[1]");
        assert.ok(!("localText" in citation));
    }

    // Neither previous v1 layout has a display proof. Never inherit new fields here.
    const v1 = { version: 1 as const, sourceText: metadata.sourceText, citations: metadata.citations };
    const legacy = { ...displayed, content: [{
        ...block,
        mpepWebSearch: { ...v1, citations: metadata.citations.map(c => ({ ...c, localText: text })) },
    }] };
    const oldBytes = Buffer.byteLength(JSON.stringify(legacy));
    const newBytes = Buffer.byteLength(JSON.stringify(displayed));
    t.diagnostic(`32 KiB part, 80 citations: ${oldBytes} -> ${newBytes} serialized bytes`);
    assert.ok(oldBytes - newBytes >= annotations.length * text.length);

    const compactV1 = { ...displayed, content: [{ ...block, mpepWebSearch: v1 }] };
    for (const message of [legacy, compactV1, displayed]) {
        const copy = JSON.parse(JSON.stringify(message));
        assert.deepEqual(project(copy), source);
        copy.content[0].text = "Edited";
        assert.deepEqual(project(copy).content, [{ type: "text", text: "Edited" }]);
    }
});

async function projection() {
    const { installDisplayProjection } = await import("../../mpep/responses-openai-hosted-tools/display-projection.ts");
    type Handler = (event: object) => { messages: AssistantMessage[] } | undefined;
    const hooks: Record<string, Handler> = {};
    installDisplayProjection({
        on(name: string, handler: Handler) { hooks[name] = handler; },
    } as unknown as ExtensionAPI);
    return {
        hooks,
        project(message: AssistantMessage) {
            return hooks.context_with_system({ messages: [message] })?.messages[0] ?? message;
        },
    };
}

async function cited() {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    const text = "Private [1]";
    const textSignature = JSON.stringify({ v: 1, id: "msg", phase: "commentary" });
    const source = fauxAssistantMessage([{ type: "text", text, textSignature }]);
    const collector = new CitationCollector("Custom sources");
    collector.observe({
        type: "response.output_item.done", item: {
            type: "message", id: "msg", content: [{ type: "output_text", text, annotations: [
                { type: "url_citation", url: "https://fixture.invalid/1", start_index: 8, end_index: 11 },
                { type: "url_citation", url: "https://fixture.invalid/2", title: "More" },
            ] }],
        },
    });
    const displayed = collector.apply(source);
    assert.ok(displayed);
    const block = displayed.content[0] as MpepWebSearchTextContent;
    assert.equal(block.text, "Private [\\[1\\]](https://fixture.invalid/1)\n\nCustom sources:\n- [More](https://fixture.invalid/2)");
    const edited = { ...displayed, content: [{ ...block, text: "Sanitized", other: true }] };
    const clean = { ...displayed, content: [{ type: "text" as const, text: "Sanitized", other: true }] };
    return { source, displayed, block, edited, clean };
}

test("citations: a context edit wins over the original signed display, without mutating history", async () => {
    const { project } = await projection();
    const { source, displayed, edited, clean } = await cited();
    const snapshot = structuredClone(edited);
    assert.deepEqual(project(JSON.parse(JSON.stringify(displayed))), source);
    assert.deepEqual(project(edited), clean);
    assert.deepEqual(edited, snapshot);
    assert.equal(project(clean), clean);
});

test("citations: stale source, signature or damaged evidence cannot restore a signed block", async () => {
    const { project } = await projection();
    const { displayed, block } = await cited();
    const metadata = block.mpepWebSearch!;
    for (const change of [
        { text: block.text + " " },
        { textSignature: "another-message" },
        { mpepWebSearch: { ...metadata, sourceText: "Other private text" } },
        { mpepWebSearch: { version: 2, sourceText: metadata.sourceText, citations: metadata.citations } },
        { mpepWebSearch: { version: 1, sourceText: metadata.sourceText, citations: [null] } },
        { mpepWebSearch: { version: 1, sourceText: metadata.sourceText, citations: [] } },
        { mpepWebSearch: { version: 99, sourceText: metadata.sourceText } },
    ]) {
        const current = { ...block, ...change };
        const projected = project({ ...displayed, content: [current] });
        assert.deepEqual(projected.content, [{ type: "text", text: current.text }]);
    }
});

test("citations: split compaction and tree replacements retain edits and never alter stored entries", async () => {
    const { hooks } = await projection();
    const { source, displayed, edited, clean } = await cited();
    const original = [displayed, edited];
    const message = { type: "message", id: "a", message: displayed };
    const edit = { type: "context_edit", targetId: "a", replacement: { content: edited.content } };
    const omit = { ...edit, replacement: null };
    const entries = [message, edit, omit];
    const before = structuredClone({ original, entries });
    const preparation = { messagesToSummarize: original, turnPrefixMessages: [edited] };
    hooks.session_before_compact({ preparation });
    const branch = entries.slice();
    hooks.session_before_tree({ preparation: { userWantsSummary: true, entriesToSummarize: branch } });
    assert.deepEqual(preparation.messagesToSummarize, [source, clean]);
    assert.deepEqual(preparation.turnPrefixMessages, [clean]);
    assert.deepEqual(branch, [
        { ...message, message: source }, { ...edit, replacement: { content: clean.content } }, omit,
    ]);
    assert.deepEqual({ original, entries }, before);
});

test("citations: v1 requires exact links, deduplicated localized footer and closing fence", async () => {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { project } = await projection();
    const url = "https://fixture.invalid/1";
    const sourceText = `[1] [doc](${url})\n~~~\ncode`;
    const source = fauxAssistantMessage([{ type: "text", text: sourceText, textSignature: "msg" }]);
    const inline = {
        partIndex: 0, text: "[1]", startIndex: 0, endIndex: 3, renderedLocation: "inline", url, title: 'a"b',
    };
    const linked = { partIndex: 0, text: "doc", startIndex: 5, endIndex: 8, renderedLocation: "already_linked", url };
    const footer = { partIndex: 0, text: "", renderedLocation: "appended", url, title: "a_b" };
    const citations = [linked, footer, { ...footer, title: "duplicate" }, inline];
    const legacy = (text: string, records: unknown[] = citations) => ({
        ...source, content: [{
            type: "text" as const, text, textSignature: "msg", mpepWebSearch: { version: 1, sourceText, citations: records },
        }],
    });
    for (const label of ["Sources", "来源"]) {
        const text = `[\\[1\\]](${url} "a\\"b") [doc](${url})\n~~~\ncode\n~~~\n\n${label}:\n- [a\\_b](${url})`;
        assert.deepEqual(project(legacy(text)), source);
        for (const changed of [text.replace("code", "edited"), text.replace(label, "Unknown"), text + "!"]) {
            assert.deepEqual(project(legacy(changed)).content, [{ type: "text", text: changed }]);
        }
        const invalid = [linked, footer, { ...inline, endIndex: 4 }];
        assert.deepEqual(project(legacy(text, invalid)).content, [{ type: "text", text }]);
    }
});

const target = "https://fixture.invalid/doc";

async function labelFixture() {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    return (text: string) => {
        const start = text.indexOf("mark");
        const annotations = [{
            type: "url_citation", url: target, text: "mark", start_index: start, end_index: start + 4,
        }];
        const source = fauxAssistantMessage([{ type: "text", text, textSignature: "label" }]);
        const collector = new CitationCollector();
        collector.observe({
            type: "response.output_item.done",
            item: { type: "message", id: "label", content: [{ type: "output_text", text, annotations }] },
        });
        const before = performance.now();
        const displayed = collector.apply(source);
        const elapsed = performance.now() - before;
        assert.ok(displayed);
        const block = displayed.content[0] as MpepWebSearchTextContent;
        return { block, elapsed };
    };
}

test("citations: preserve nested, escaped and incomplete labels and conservative offsets", async () => {
    const repair = await labelFixture();
    const cases = {
        already_linked: [
            `[outer [mark] tail](${target})`,
            `[unclosed [mark](${target})`,
            `[left \\] mark](${target})`,
            `[left \\[ mark](${target})`,
            `[mark][key]\n\n[key]: ${target}`,
            `[mark][]\n\n[mark]: ${target}`,
            `[mark]\n\n[mark]: ${target}`,
        ],
        inline: [
            `[mark](${target}`,
            `\\[mark](${target})`,
            `\\\\[mark](${target})`,
            `[mark \\\\[child](${target})`,
            "[mark][missing",
            "mark😀",
        ],
        appended: [
            "[mark](https://fixture.invalid/other)",
            "[mark][unknown]",
            `\`[mark](${target})\``,
            `~~~\n[mark](${target})`,
            `[mark]: ${target}`,
            "😀mark",
        ],
    };
    for (const [placement, inputs] of Object.entries(cases)) {
        for (const text of inputs) {
            const { block } = repair(text);
            assert.equal(block.mpepWebSearch?.citations[0].renderedLocation, placement, text);
            if (placement === "already_linked") assert.equal(block.text, text);
            if (placement === "inline") assert.equal(block.text, text.replace("mark", `[mark](${target})`));
            if (placement === "appended") assert.ok(block.text.startsWith(text) && block.text.includes("Sources:"));
        }
    }
});

test("citations: long unmatched prefixes still allow an intact nested link", async t => {
    const repair = await labelFixture();
    const link = `[mark](${target})`;
    for (let i = 0; i < 10; i++) repair("[".repeat(256) + link);
    // Compare like-for-like medians without asserting machine-dependent wall times.
    for (const size of [2048, 4096, 8192]) {
        const text = "[".repeat(size) + link;
        const times = [];
        for (let i = 0; i < 7; i++) {
            const { block, elapsed } = repair(text);
            assert.equal(block.text, text);
            assert.equal(block.mpepWebSearch?.citations[0].renderedLocation, "already_linked");
            times.push(elapsed);
        }
        times.sort((a, b) => a - b);
        t.diagnostic(`${size} unmatched labels: median apply ${times[3].toFixed(3)} ms`);
    }
});
