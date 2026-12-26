import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { getCurrentTools, type Api, type Model, type Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { createMediaTool, getMediaDeclaration } from "../../media-reader/tool/definition.ts";
import { usesNativeVideo } from "../../shared/media/access.ts";
import { responsesSource } from "../responses-source.ts";
import { copyData, fingerprint, project, requireEvidence, type Projection } from "./transcript.ts";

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

/** Source IDs and roles are not recoverable from provider text. Pin them before
 * Pi converts summaries or a hook has a chance to substitute an equivalent user. */
function provenance(branch: Branch) {
    let cursor = 0;
    const sources = branch.entries.map(({ sourceEntry, messages }) => {
        for (const message of messages) {
            requireEvidence(branch.messages[cursor++] === message);
            switch (sourceEntry.type) {
                case "message":
                    requireEvidence(message.role === sourceEntry.message.role &&
                        ["system", "user", "assistant", "toolResult"].includes(message.role));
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
        return [id, parentId, type, messages.map(message => message.role)];
    });
    requireEvidence(cursor === branch.messages.length);
    return sources;
}

/** Pi loads the reader and BTW in separate Jiti graphs. Verify the physical
 * entry and compare inert data, not the identities of the two schema objects.
 * Package installs report the package source instead of a top-level label. */
function readerReference(reader: Tool, registered: ToolInfo) {
    const { path, origin, source, scope, baseDir } = registered.sourceInfo;
    requireEvidence(isAbsolute(path) && resolve(path) === readerPath);
    const readerDir = dirname(readerPath);
    if (origin === "package") {
        // Pi can load the single entry, the mpep workspace or the root manifest.
        const workspace = dirname(readerDir);
        requireEvidence(source && baseDir && isAbsolute(baseDir) &&
            [readerDir, workspace, dirname(workspace)].includes(resolve(baseDir)));
    } else {
        requireEvidence(origin === "top-level" && (source === "local" ||
            (source === "cli" && scope === "temporary") || (source === "auto" && scope !== "temporary")));
        if (source === "local" && scope === "temporary") requireEvidence(baseDir === readerDir);
    }
    requireEvidence(registered.exposure === "direct" && !registered.namespace && !registered.reachesTools);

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

/** Only the direct-declaration modes attested by the installed factories are
 * supported. Never strip arbitrary tools by name or relax a system section.
 * These are expected projections for comparison, not a fallback request. */
export function inspectBranch(scope: SnapshotScope, branch: Branch) {
    const sources = provenance(branch);
    const view = project(branch.messages, scope.model);
    const active = new Set(scope.api.getActiveTools());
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
    if (changed || grammar || declared.some(tool => tool.name === "codemode")) {
        checkCodemode(scope, active, catalog, declared, view);
    }
    const digest = fingerprint({ sources, origins, view });
    const attachment = declared.find(tool => tool.name === "attach_video");
    const reader = declared.find(tool => tool.name === "read_media");
    if (!attachment && !reader) return { digest, hook: view, physical: view, hosted: false, native: false };

    const owns = (name: string, expected: string) => {
        const path = origins.find(([tool]) => tool === name)?.[1];
        return !!path && isAbsolute(path) && resolve(path) === expected;
    };
    const hosted = owns("attach_video", hostedPath);
    requireEvidence(!attachment || hosted);
    requireEvidence(!reader || owns("read_media", readerPath));
    const native = usesNativeVideo(scope.registry, scope.model);
    const head = view.messages.find(message => message.role === "system");
    requireEvidence(head?.toolsAdded && !head.toolsRemoved?.length);
    requireEvidence(view.messages.filter(message => message.role === "system").length === 1 &&
        head.toolsAdded.length === declared.length);
    const tools: Tool[] = [];
    for (const tool of head.toolsAdded) {
        if (tool === attachment) continue;
        if (tool === reader) {
            if (!native) tools.push(copyData(getMediaDeclaration("basic")) as Tool);
        } else {
            tools.push(tool);
        }
    }
    const withTools = (added: Tool[]): Projection => {
        const system = { ...head, toolsAdded: added.length ? added : undefined };
        return { messages: view.messages.map(message => message === head ? system : message), reasoning: view.reasoning };
    };
    const hook = withTools(tools);
    // The native bridge can move its declaration to the end. This shape must
    // independently match BOTH the physical transcript and the actual POST.
    const physical = native && attachment ? withTools([...tools, attachment]) : hook;
    return { digest, hook, physical, hosted, native };
}
