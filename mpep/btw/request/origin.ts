import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { getCurrentTools, type Api, type Model, type Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMediaDeclaration } from "../../media-reader/tool/definition.ts";
import { usesNativeVideo } from "../../shared/media/access.ts";
import { copyData, fingerprint, project, requireEvidence, type Projection } from "./transcript.ts";

type Manager = Pick<ExtensionContext["sessionManager"],
    "getHeader" | "getSessionId" | "getSessionFile" | "getLeafId" | "getLeafEntry" | "buildSessionProjection">;

export interface SnapshotScope {
    readonly manager: Manager;
    readonly model: Model<Api>;
    readonly signal: AbortSignal;
    readonly api: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">;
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

/** Only the direct-declaration modes attested by the installed factories are
 * supported. Never strip arbitrary tools by name or relax a system section.
 * These are expected projections for comparison, not a fallback request. */
export function inspectBranch(scope: SnapshotScope, branch: Branch) {
    const sources = provenance(branch);
    const view = project(branch.messages, scope.model);
    const active = new Set(scope.api.getActiveTools());
    const catalog = scope.api.getAllTools();
    const declared = getCurrentTools(view.messages);
    const origins = declared.map(tool => {
        const matches = catalog.filter(item => item.name === tool.name);
        requireEvidence(active.has(tool.name) && matches.length === 1);
        const { description, parameters, sourceInfo } = matches[0];
        requireEvidence(description === tool.description && isDeepStrictEqual(copyData(parameters), tool.parameters));
        requireEvidence(sourceInfo.path);
        return [tool.name, sourceInfo.path];
    });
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
