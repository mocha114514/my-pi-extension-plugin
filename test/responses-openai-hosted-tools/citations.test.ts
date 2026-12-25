import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { MpepWebSearchTextContent } from "../../mpep/responses-openai-hosted-tools/citations.ts" with { "resolution-mode": "import" };

test("citations: store the source once and restore both current and legacy v1 records", async t => {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    const { installDisplayProjection } = await import("../../mpep/responses-openai-hosted-tools/display-projection.ts");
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

    // Reconstruct the previous per-citation field on the exact same displayed message.
    const legacy = { ...displayed, content: [{
        ...block,
        mpepWebSearch: { ...metadata, citations: metadata.citations.map(c => ({ ...c, localText: text })) },
    }] };
    const oldBytes = Buffer.byteLength(JSON.stringify(legacy));
    const newBytes = Buffer.byteLength(JSON.stringify(displayed));
    t.diagnostic(`32 KiB part, 80 citations: ${oldBytes} -> ${newBytes} serialized bytes`);
    assert.ok(oldBytes - newBytes >= annotations.length * text.length);

    type Messages = { messages: (typeof source)[] };
    let project!: (event: Messages) => Messages;
    installDisplayProjection({
        on(name: string, handler: typeof project) {
            if (name === "context_with_system") project = handler;
        },
    } as unknown as ExtensionAPI);
    for (const message of [legacy, displayed]) {
        const copy = JSON.parse(JSON.stringify(message));
        assert.deepEqual(project({ messages: [copy] }).messages, [source]);
    }
});
