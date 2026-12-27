import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { getCurrentTools, type Api, type AssistantMessage, type Model, type Tool } from "@earendil-works/pi-ai";
import {
    createToolSearchExtension, getPackageDir,
    type ExtensionAPI, type ExtensionContext, type ToolDefinition, type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { resolve as resolveImport } from "import-meta-resolve";
import { createMediaTool, getMediaDeclaration } from "../../media-reader/tool/definition.ts";
import { verifiedCitationSource, type MpepWebSearchTextContent } from "../../responses-openai-hosted-tools/citations.ts";
import { isCommittedCitation } from "../../shared/citation-source.ts";
import { mediaDeclarationMode, usesNativeVideo } from "../../shared/media/access.ts";
import { responsesSource } from "../responses-source.ts";
import { copyData, fingerprint, omittedReply, project, requireEvidence, type Projection } from "./transcript.ts";

type Manager = Pick<ExtensionContext["sessionManager"],
    "getHeader" | "getSessionId" | "getSessionFile" | "getLeafId" | "getLeafEntry" | "buildSessionProjection">;

export interface SnapshotScope {
    readonly manager: Manager;
    readonly model: Model<Api>;
    readonly signal: AbortSignal;
    readonly api: Pick<ExtensionAPI, "getActiveTools" | "getAllTools"> & Partial<Pick<ExtensionAPI, "getSettings">>;
    readonly registry: ExtensionContext["modelRegistry"];
}

type Branch = ReturnType<Manager["buildSessionProjection"]>;
const hostedPath = fileURLToPath(new URL("../../responses-openai-hosted-tools/index.ts", import.meta.url));
const readerPath = fileURLToPath(new URL("../../media-reader/index.ts", import.meta.url));

// Only the persisted branch needs presentation repair. The main hook, physical
// context, POST and current reply must independently pass their normal checks.
function citationHistory(
    scope: SnapshotScope, row: Branch["entries"][number]["sourceEntry"],
    message: AssistantMessage, marks: [number, string][],
): AssistantMessage {
    const blocks = Object.getOwnPropertyDescriptor(message, "content")?.value;
    if (!Array.isArray(blocks) || omittedReply(message)) return message;
    let content: typeof message.content | undefined;
    for (let slot = 0; slot < blocks.length; slot++) {
        const block = Object.getOwnPropertyDescriptor(blocks, slot)?.value;
        if (!block || !Object.hasOwn(block, "mpepWebSearch")) continue;
        const metadata = Object.getOwnPropertyDescriptor(block, "mpepWebSearch")?.value;
        requireEvidence(row.type === "message" && row.message === message && metadata &&
            isCommittedCitation(scope.registry, scope.manager, row, slot, block, metadata));
        const fields = Object.getOwnPropertyDescriptors(block);
        requireEvidence(Object.getPrototypeOf(block) === Object.prototype && Reflect.ownKeys(fields).length === 4 &&
            fields.type?.value === "text" && typeof fields.text?.value === "string" &&
            typeof fields.textSignature?.value === "string");
        const cited = block as MpepWebSearchTextContent;
        const text = verifiedCitationSource(cited);
        requireEvidence(text !== undefined && typeof metadata.displayDigest === "string");
        // Pin the display even when an already-linked answer has identical wire text.
        marks.push([slot, metadata.displayDigest]);
        // Do not invoke getters on neighboring blocks, even while copying the array.
        content ??= Array.from({ length: blocks.length }, (_, i) => Object.getOwnPropertyDescriptor(blocks, i)?.value);
        content[slot] = { type: "text", text, textSignature: cited.textSignature };
    }
    if (!content) return message;
    // Preserve descriptors: spreading the source could invoke an unrelated getter.
    return Object.create(Object.getPrototypeOf(message), {
        ...Object.getOwnPropertyDescriptors(message), content: { value: content, enumerable: true },
    }) as typeof message;
}

/** Source IDs and roles are not recoverable from provider text. Pin them before
 * Pi converts summaries or a hook has a chance to substitute an equivalent user. */
function provenance(scope: SnapshotScope, branch: Branch) {
    let cursor = 0;
    let lastCitation = -1;
    let lastUser = -1;
    let history: Branch["messages"] | undefined;
    const sources = branch.entries.map(({ sourceEntry, messages }) => {
        const marks: [number, string][] = [];
        for (const message of messages) {
            requireEvidence(branch.messages[cursor++] === message);
            switch (sourceEntry.type) {
                case "message":
                    requireEvidence(message.role === sourceEntry.message.role &&
                        ["system", "user", "assistant", "toolResult"].includes(message.role));
                    if (message.role === "user" && message === sourceEntry.message) lastUser = cursor - 1;
                    if (message.role === "assistant") {
                        const original = citationHistory(scope, sourceEntry, message, marks);
                        if (original !== message) {
                            lastCitation = cursor - 1;
                            (history ??= branch.messages.slice())[lastCitation] = original;
                        }
                    }
                    break;
                case "custom_message":
                    requireEvidence(message.role === "custom" && message.customType === sourceEntry.customType);
                    break;
                case "compaction":
                    requireEvidence(message.role === "compactionSummary" || message.role === "system");
                    break;
                case "branch_summary":
                    requireEvidence(message.role === "branchSummary");
                    break;
                default:
                    requireEvidence(false);
            }
        }
        const { id, parentId, type } = sourceEntry;
        return [id, parentId, type, messages.map(message => message.role), marks];
    });
    requireEvidence(cursor === branch.messages.length);
    const view = project(history ?? branch.messages, scope.model);
    if (history) {
        const user = view.messages[lastUser];
        requireEvidence(lastUser > lastCitation && user.role === "user" && (typeof user.content === "string"
            ? user.content.trim() : user.content.some(block => block.type === "text" && block.text.trim())));
    }
    return { sources, view };
}

/** Media extensions live in separate Jiti graphs. Package installs report
 * the package source instead of a top-level label. */
function mediaOrigin(registered: ToolInfo, entry: string) {
    const { path, origin, source, scope, baseDir } = registered.sourceInfo;
    requireEvidence(isAbsolute(path) && resolve(path) === entry);
    const entryDir = dirname(entry);
    if (origin === "package") {
        // Pi can load the single entry, the mpep workspace or the root manifest.
        const workspace = dirname(entryDir);
        requireEvidence(source && baseDir && isAbsolute(baseDir) &&
            [entryDir, workspace, dirname(workspace)].includes(resolve(baseDir)));
    } else {
        requireEvidence(origin === "top-level" && (source === "local" ||
            (source === "cli" && scope === "temporary") || (source === "auto" && scope !== "temporary")));
        if (source === "local" && scope === "temporary") requireEvidence(baseDir === entryDir);
    }
    requireEvidence(registered.exposure === "direct" && !registered.namespace && !registered.reachesTools);
}

function readerReference(reader: Tool, registered: ToolInfo) {
    mediaOrigin(registered, readerPath);
    const unavailable = (): never => { throw new Error("Declaration only"); };
    const { name, label, description, parameters, outputSchema } = createMediaTool({
        getReader: unavailable, requireAccess: unavailable, stageAudio: unavailable,
    });
    // Pin the reader schemas separately: even in a shared graph, mutating a
    // module-level schema must not change both the evidence and its oracle.
    const input = copyData(parameters) as object;
    const output = copyData(outputSchema) as object;
    requireEvidence(fingerprint([input, output]) === "bea61469b3885ba2213b25e13a090bd80908ec45385a7812fb19eb8c053ce90f");
    // inspectBranch already matched the registered input to this projection.
    requireEvidence(reader.name === name && registered.description === description);
    requireEvidence(isDeepStrictEqual(reader.parameters, input) && isDeepStrictEqual(copyData(registered.outputSchema), output));
    return { name, label, description, parameters: input, outputSchema: output, execute: unavailable };
}

/** Reproduce the locked host's description transform on verified declarations.
 * This isolated factory has no session, event bus, scripts or registered
 * tools. Only its fresh, verified definition supplies a prepareLoadout hook. */
function codemodeReference(reader?: ReturnType<typeof readerReference>) {
    const source = responsesSource();
    const factories = source?.codemodeFactories(source.root.getCurrentTools !== getCurrentTools);
    requireEvidence(factories);
    let code: Pick<ToolDefinition, "name" | "description" | "parameters" | "outputSchema" |
        "constrainedSampling" | "prepareLoadout"> | undefined;
    const sink: Pick<ExtensionAPI, "registerTool" | "on"> = {
        registerTool(definition) { code = definition; },
        on: () => () => {},
    };
    factories.createCodemodeExtension({ mode: "on" })(sink as ExtensionAPI);
    requireEvidence(code?.name === "codemode" && code.prepareLoadout);

    const tools = [
        factories.createReadTool("."),
        factories.createBashTool("."),
        factories.createPowerShellTool("."),
    ];
    // The renderer only needs inert declarations. Never give it a shell,
    // reader or a schema object which another extension could have mutated.
    const declarations = tools.map(tool => ({
        name: tool.name, label: tool.label, description: tool.description,
        parameters: copyData(tool.parameters) as object,
        outputSchema: copyData(tool.outputSchema) as object,
        async execute(): Promise<never> { throw new Error("Declaration only"); },
    }));
    if (reader) declarations.push(reader);
    const changes = code.prepareLoadout({
        declared: declarations, registered: declarations, callable: declarations,
        getExposure: () => "direct", getNamespace: () => undefined, getPromptGuidelines: () => [],
    });
    requireEvidence(changes?.descriptions && !changes.hiddenDeclarations);
    const descriptions = changes.descriptions;
    const reference = [...tools, code];
    // Module-level schemas are shared objects. Identity rejects a copy; the
    // 1.11.0 shape pin also rejects in-place drift. Codemode's own description
    // includes the install path and is compared directly, not hashed here.
    requireEvidence(fingerprint(reference.map(tool => [
        tool.name, copyData(tool.parameters), copyData(tool.outputSchema ?? null),
        copyData(tool.constrainedSampling), descriptions[tool.name] ?? null,
    ])) === "072914e8793aa87661951fbf100cb0f81d00e12663e3bc821f114cf18a661df8");
    return { reference, descriptions, code };
}

/** Pi can emit earlier declarations in additional_tools even after a removal.
 * Check every occurrence, not just the last entry in getCurrentTools. Never
 * enable the encoder's grammar switch for an arbitrary third-party tool. */
export function grammarDeclaration(messages: Readonly<Projection["messages"]>) {
    let declaration: Tool | undefined;
    for (const message of messages) {
        if (message.role !== "system") continue;
        let seen = false;
        for (const tool of message.toolsAdded ?? []) {
            const sampling = tool.constrainedSampling;
            if (tool.name !== "codemode" && (!sampling || sampling.type !== "grammar")) continue;
            requireEvidence(!seen && tool.name === "codemode" && sampling && sampling.type === "grammar");
            requireEvidence(!declaration || isDeepStrictEqual(tool, declaration));
            declaration = tool;
            seen = true;
        }
    }
    if (!declaration) return;
    requireEvidence(getCurrentTools(messages).includes(declaration));
    return declaration;
}

/** Derive the only allowed custom wire shape independently of the POST. */
export function codemodeGrammar(declaration: Tool) {
    const { code } = codemodeReference();
    requireEvidence(isDeepStrictEqual(declaration, copyData({
        name: code.name, description: code.description, parameters: code.parameters,
        constrainedSampling: code.constrainedSampling,
    })));
    const sampling = code.constrainedSampling;
    requireEvidence(sampling && sampling.type === "grammar" && sampling.variants.openai_lark);
    return {
        type: "custom", name: code.name, description: code.description,
        format: { type: "grammar", syntax: "lark", definition: sampling.variants.openai_lark },
    };
}

/** getAllTools retains the built-in schema identities. A matching serialized
 * declaration alone does not establish the origin or activation of a tool. */
function checkCodemode(scope: SnapshotScope, active: Set<string>, catalog: ToolInfo[], declared: Tool[], view: Projection) {
    requireEvidence(scope.model.api === "openai-responses");
    requireEvidence(active.has("codemode") && declared.some(tool => tool.name === "codemode") && scope.api.getSettings);
    const mode = scope.api.getSettings().codemode?.mode;
    requireEvidence(mode === undefined || mode === "on");
    const reader = declared.find(tool => tool.name === "read_media");
    const media = reader && readerReference(reader, catalog.find(entry => entry.name === reader.name)!);
    const { reference, descriptions } = codemodeReference(media);
    for (const tool of declared) {
        if (tool === reader) {
            // Require the complete native transform even if the original text
            // would otherwise pass the unchanged third-party declaration case.
            requireEvidence(tool.constrainedSampling === undefined && tool.description === descriptions[tool.name]);
            continue;
        }
        const registered = catalog.find(entry => entry.name === tool.name)!;
        const original = reference.find(entry => entry.name === tool.name);
        if (!original && tool.description === registered.description) continue;
        const code = tool.name === "codemode";
        const { sourceInfo } = registered;
        requireEvidence(original && sourceInfo.source === "builtin" && sourceInfo.path === `builtin:${tool.name}` &&
            sourceInfo.scope === "temporary" && sourceInfo.origin === "top-level");
        requireEvidence(registered.exposure === (code ? "model-only" : "direct") && !registered.namespace);
        requireEvidence(registered.parameters === original.parameters && registered.outputSchema === original.outputSchema);
        requireEvidence(registered.description === original.description &&
            tool.description === (code ? original.description : descriptions[tool.name]));
        requireEvidence(isDeepStrictEqual(tool.constrainedSampling, copyData(original.constrainedSampling)));
    }
    // Both custom calls and functions become toolCall in Pi. Only an
    // unambiguous Responses function item may cross this new path.
    for (const message of view.messages) {
        if (message.role !== "assistant") continue;
        for (const block of message.content) {
            if (block.type === "toolCall") requireEvidence(/^[^|]+\|fc_[^|]+$/.test(block.id));
        }
    }
}

type Search = typeof import("@earendil-works/pi-codemode/discovery").searchCatalog;
type Declarable = typeof import("@earendil-works/pi-mcp").isMcpInputSchemaDeclarable;

/** Resolve only Pi's locked, pure discovery helpers. Never execute a live
 * tool, call its reachability hook, or change the session's active set. */
function discovery() {
    const source = responsesSource();
    requireEvidence(source);
    const bundled = source.root.getCurrentTools !== getCurrentTools;
    // This existing witness checks the installed 1.11 host and SDK identities.
    // No Codemode loadout is constructed or enabled here.
    requireEvidence(source.codemodeFactories(bundled));
    const host = realpathSync.native(getPackageDir());
    const parent = pathToFileURL(join(host, "package.json"));
    const load = createRequire(parent);
    const index = join(host, bundled ? "dist/bundle" : "dist", "index.js");
    requireEvidence(load(index).createToolSearchExtension === createToolSearchExtension);

    function pinned(file: string, digest: string) {
        requireEvidence(realpathSync.native(file) === file &&
            createHash("sha256").update(readFileSync(file)).digest("hex") === digest);
        return file;
    }
    if (!bundled) {
        const dir = join(host, "dist/extensions/tool-search");
        pinned(join(dir, "index.js"), "1b989bcfd70485fc71535c33b3c1d02e12ec7450589e5b9da3fccbdf7f8451d7");
        pinned(join(dir, "tool.js"), "81d017e039487aacfd367f26a05b116fbebd3323b6e8216f211750bd78e179cb");
    }
    function dependency(name: string, entry: string) {
        const file = fileURLToPath(resolveImport(name, parent.href));
        const modules = dirname(dirname(host));
        requireEvidence(file === join(modules, entry) || file === join(host, "node_modules", entry));
        return dirname(file);
    }
    const code = dependency("@earendil-works/pi-codemode/discovery", "@earendil-works/pi-codemode/dist/discovery.js");
    const mcp = dependency("@earendil-works/pi-mcp", "@earendil-works/pi-mcp/dist/index.js");
    pinned(join(code, "ranking.js"), "1dfe64574761761d9dd6468d54969745de9bca63d31d133231c03428104e5859");
    const discoveryFile = pinned(join(code, "discovery.js"),
        "b1523540261a6bc14fbab1f8a28dcf9503e961d3b5a89000d0ffdd97ec3b9fec");
    const schemaFile = pinned(join(mcp, "input-schema.js"),
        "55d8dc06db3909b67e2eade0e1f70557e2d4c56c596c1e40be37eee53b039480");
    const { searchCatalog }: { searchCatalog: Search } = load(discoveryFile);
    const { isMcpInputSchemaDeclarable }: { isMcpInputSchemaDeclarable: Declarable } = load(schemaFile);
    return { searchCatalog, isMcpInputSchemaDeclarable };
}

let discoveryHelpers: ReturnType<typeof discovery> | undefined;

function searchReference(registered: ToolInfo) {
    const { path, origin, source, scope } = registered.sourceInfo;
    requireEvidence(path === "builtin:tool-search" && source === "builtin" &&
        origin === "top-level" && scope === "temporary");
    requireEvidence(registered.exposure === "model-only" && !registered.namespace &&
        typeof registered.reachesTools === "function" && registered.outputSchema === undefined);
    const helpers = (discoveryHelpers ??= discovery());
    let reference: Pick<ToolDefinition, "name" | "description" | "parameters"> | undefined;
    const sink: Pick<ExtensionAPI, "registerTool"> = {
        registerTool(definition) { reference = definition; },
    };
    createToolSearchExtension()(sink as ExtensionAPI);
    requireEvidence(reference && reference.parameters === registered.parameters &&
        reference.description === registered.description);
    // Identity rejects copies. Pin the data too, since the schema is shared.
    requireEvidence(fingerprint([reference.name, reference.description, copyData(reference.parameters)]) ===
        "e50a2d2c33e699a9c9aa13f1f1a5c2bda985016fdaf247e7227c86e0a775c2cf");
    return helpers;
}

/** Reconstruct the candidate set as it stood immediately before this call.
 * Neither a successful-looking result nor a matching final loadout is enough. */
function matchesFor(
    args: Record<string, unknown>, catalog: ToolInfo[], seen: Set<string>, helpers: ReturnType<typeof discovery>,
) {
    const { query, limit = 8 } = args;
    requireEvidence(typeof query === "string" && query.trim() && typeof limit === "number" &&
        Number.isInteger(limit) && limit > 0 && Object.keys(args).every(key => key === "query" || key === "limit"));
    const tools = [];
    const namespaces = [];
    for (const entry of catalog) {
        if (seen.has(entry.name) || (entry.exposure !== "deferred" && entry.exposure !== "codemode")) continue;
        const inputSchema = copyData(entry.parameters) as Record<string, unknown>;
        if (!helpers.isMcpInputSchemaDeclarable(inputSchema)) continue;
        const namespace = entry.namespace && copyData(entry.namespace) as typeof entry.namespace;
        if (namespace) namespaces.push(namespace);
        tools.push({ name: entry.name, description: entry.description, inputSchema, namespace: namespace?.name });
    }
    return helpers.searchCatalog({ tools, namespaces }, query, limit).map(tool => tool.name);
}

/** This path covers plain, append-only Tool Search on a physical Responses
 * model. Keep the two timelines separate: registrations attest definitions;
 * only a committed declaration makes a name available for a later call. */
function checkSearchHistory(
    model: Model<"openai-responses">, branch: Branch, view: Projection, catalog: ToolInfo[], active: string[],
) {
    requireEvidence(model.api === "openai-responses" && model.compat?.supportsMidConvoSystemMessages === true &&
        model.compat.supportsAdditionalTools === true);
    const head = view.messages[0];
    requireEvidence(head.role === "system" && head.toolsAdded && !head.toolsRemoved);
    const registry = new Map(catalog.map(t => [t.name, t]));
    const search = registry.get("tool_search");
    requireEvidence(search && registry.size === catalog.length);
    const helpers = searchReference(search);
    const seen = new Set<string>();
    for (const tool of head.toolsAdded) {
        const entry = registry.get(tool.name);
        requireEvidence(entry && !seen.has(tool.name) && entry.description === tool.description);
        requireEvidence(entry.exposure === "direct" || entry.exposure === "model-only");
        // getAllTools omits sampling. Only the locked direct built-ins below
        // supply this option in the supported initial loadout.
        const strict = entry.sourceInfo.source === "builtin" && entry.sourceInfo.path === `builtin:${tool.name}` &&
            ["read", "bash", "edit", "write"].includes(tool.name);
        const sampling = strict ? { type: "json_schema", strict: "prefer" } : undefined;
        requireEvidence(isDeepStrictEqual(tool.constrainedSampling, sampling));
        if (tool.name === "read_media") {
            readerReference(tool, entry);
        } else if (tool.name === "attach_video") {
            mediaOrigin(entry, hostedPath);
            // registerAttachment creates a fresh schema in each Jiti graph.
            requireEvidence(entry.outputSchema === undefined &&
                fingerprint([tool.name, tool.description, tool.parameters]) ===
                "16ed59362c77c4f94683ee4dad8a1fba00e72cad5b007c181de2e4f9d232ee26");
        }
        seen.add(tool.name);
    }
    requireEvidence(seen.has(search.name));

    // project() already checks unique call IDs and complete call/result pairs.
    // Read loaded names only from their actual session rows, never the hook or
    // a provider payload. The details are witnesses, not side-chat messages.
    const committed = new Set(branch.entries.flatMap(({ sourceEntry, messages }) =>
        sourceEntry.type === "message" && messages.length === 1 && messages[0] === sourceEntry.message ? messages : []));
    let pending: string[] | undefined;
    for (const [index, message] of view.messages.entries()) {
        const raw = branch.messages[index];
        if (message.role === "system") {
            requireEvidence(raw.role === "system" && committed.has(raw));
            if (index === 0) continue;
            requireEvidence(pending?.length && message.content === "" && message.toolsAdded &&
                Object.getOwnPropertyNames(raw).every(key => ["role", "content", "timestamp", "toolsAdded"].includes(key)));
            requireEvidence(isDeepStrictEqual(message.toolsAdded.map(t => t.name), pending));
            for (const tool of message.toolsAdded) {
                const entry = registry.get(tool.name);
                requireEvidence(entry && !seen.has(tool.name) && entry.exposure === "deferred" &&
                    !entry.namespace && !entry.reachesTools && tool.constrainedSampling === undefined &&
                    entry.description === tool.description);
                const { source, path, scope, origin } = entry.sourceInfo;
                requireEvidence(source === "sdk"
                    ? path === `<sdk:${tool.name}>` && scope === "temporary" && origin === "top-level"
                    : isAbsolute(path) && (origin === "top-level" || origin === "package"));
                seen.add(tool.name);
            }
            pending = undefined;
            continue;
        }
        if (message.role !== "assistant") continue;
        const calls = message.content.filter(block => block.type === "toolCall");
        for (const call of calls) {
            requireEvidence(message.stopReason === "toolUse" && call.namespace === undefined && /^[^|]+\|fc_[^|]+$/.test(call.id));
            requireEvidence(seen.has(call.name) && call.name !== "attach_video");
            if (call.name !== search.name) continue;
            const result = view.messages[index + 1];
            const original = branch.messages[index + 1];
            requireEvidence(calls.length === 1 && committed.has(raw) && committed.has(original));
            requireEvidence(original?.role === "toolResult" && result?.role === "toolResult" &&
                !result.isError && result.toolCallId === call.id);
            const loaded = matchesFor(call.arguments, catalog, seen, helpers);
            const details = Object.getOwnPropertyDescriptor(original, "details")?.value;
            requireEvidence(isDeepStrictEqual(copyData(details), { loaded }));
            const text = loaded.length === 0 ? "No matching tools found." :
                `Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:\n` +
                loaded.map(name => `- ${name}: ${registry.get(name)!.description.trim().split(/\r?\n/)[0]}`).join("\n");
            requireEvidence(isDeepStrictEqual(result.content, [{ type: "text", text }]));
            if (loaded.length) {
                requireEvidence(view.messages[index + 2]?.role === "system");
                pending = loaded;
            }
        }
    }
    requireEvidence(!pending && isDeepStrictEqual([...seen], active));
}

/** Only the direct-declaration modes attested by the installed factories are
 * supported. Never strip arbitrary tools by name or relax a system section.
 * These are expected projections for comparison, not a fallback request. */
export function inspectBranch(scope: SnapshotScope, branch: Branch) {
    const { sources, view } = provenance(scope, branch);
    const activeNames = scope.api.getActiveTools();
    const active = new Set(activeNames);
    const catalog = scope.api.getAllTools();
    const declared = getCurrentTools(view.messages);
    let changed = false;
    const origins = declared.map(tool => {
        const matches = catalog.filter(item => item.name === tool.name);
        requireEvidence(active.has(tool.name) && matches.length === 1);
        const { description, parameters, sourceInfo } = matches[0];
        requireEvidence(isDeepStrictEqual(copyData(parameters), tool.parameters));
        if (description !== tool.description) changed = true;
        requireEvidence(sourceInfo.path);
        return [tool.name, sourceInfo.path];
    });
    // Codemode may be active without changing any other description, e.g.
    // when the remaining tools resolve to plain text. Still attest its source.
    const model = scope.model as Model<"openai-responses">;
    const grammar = model.compat?.supportsOpenAIGrammarTools && grammarDeclaration(view.messages);
    // Initial declarations follow the loadout order. Later Pi changes remove
    // then append definitions; their order comes from the transcript itself.
    if (grammar && view.messages.filter(message => message.role === "system").length === 1) {
        requireEvidence(isDeepStrictEqual(declared.map(tool => tool.name), [...active]));
    }
    const codemode = changed || grammar || declared.some(tool => tool.name === "codemode");
    if (codemode) checkCodemode(scope, active, catalog, declared, view);
    const attachment = declared.find(tool => tool.name === "attach_video");
    const reader = declared.find(tool => tool.name === "read_media");
    // Recheck the installed mode at open time too. An audio revocation need
    // not change the branch, the registered superset or the basic hook.
    const mode = reader && mediaDeclarationMode(scope.registry, scope.manager, model);
    const digest = fingerprint({ sources, origins, view, mode });
    if (!attachment && !reader) return { digest, hook: view, physical: view, hosted: false, native: false };

    const owns = (name: string, expected: string) => {
        const path = origins.find(([tool]) => tool === name)?.[1];
        return !!path && isAbsolute(path) && resolve(path) === expected;
    };
    const hosted = owns("attach_video", hostedPath);
    requireEvidence(!attachment || hosted);
    requireEvidence(!reader || owns("read_media", readerPath));
    const native = usesNativeVideo(scope.registry, scope.model);
    if (reader) {
        requireEvidence(native ? mode === "hidden" || mode === "audio-only" : mode === "basic" || mode === "full");
    }
    const audio = mode === "full" || mode === "audio-only";
    if (audio) {
        // Only the declaration is new. Do not admit a media exchange, even
        // when its public result looks like ordinary text without attachments.
        requireEvidence(!view.messages.some(message => message.role === "toolResult" &&
            (message.toolName === "read_media" || message.toolName === "attach_video")));
    }
    const head = view.messages.find(message => message.role === "system");
    requireEvidence(head?.toolsAdded && !head.toolsRemoved?.length);
    requireEvidence(!attachment || head.toolsAdded.includes(attachment));
    requireEvidence(!reader || head.toolsAdded.includes(reader));
    if (view.messages.filter(message => message.role === "system").length === 1) {
        requireEvidence(head.toolsAdded.length === declared.length);
        // Codemode and the incremental Tool Search path verify the reader themselves.
        if (audio && reader && !codemode) {
            readerReference(reader, catalog.find(tool => tool.name === reader.name)!);
            requireEvidence(reader.constrainedSampling === undefined);
        }
        // A successful native load cannot already have been in the initial
        // declaration. Do not let folding the entire delta select this path.
        if (catalog.some(t => t.name === "tool_search" && t.sourceInfo.path === "builtin:tool-search")) {
            for (const message of branch.messages) {
                if (message.role !== "toolResult" || message.toolName !== "tool_search" || message.isError) continue;
                const details = Object.getOwnPropertyDescriptor(message, "details")?.value;
                const loaded = details && Object.getOwnPropertyDescriptor(details, "loaded")?.value;
                requireEvidence(!Array.isArray(loaded) || !loaded.length);
            }
        }
    } else {
        requireEvidence(!native && !changed && !declared.some(tool => tool.name === "codemode"));
        checkSearchHistory(model, branch, view, catalog, activeNames);
    }
    // The context hook never exposes audio. Only the physical overlay can
    // replace basic with full/audio-only, in the original declaration slot.
    const initial = head.toolsAdded;
    const withTools = (outbound: boolean): Projection => {
        const added: Tool[] = [];
        for (const tool of initial) {
            if (tool === attachment) continue;
            if (tool !== reader) {
                added.push(tool);
            } else if (mode && mode !== "hidden") {
                added.push(copyData(getMediaDeclaration(outbound ? mode : "basic")) as Tool);
            }
        }
        // The native bridge appends its declaration after the hook.
        if (outbound && native && attachment) added.push(attachment);
        const system = { ...head, toolsAdded: added.length ? added : undefined };
        return { messages: view.messages.map(message => message === head ? system : message), reasoning: view.reasoning };
    };
    const hook = withTools(false);
    const physical = audio || (native && attachment) ? withTools(true) : hook;
    return { digest, hook, physical, hosted, native };
}
