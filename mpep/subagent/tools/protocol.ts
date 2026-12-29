/** Model-facing data only. Pi's details keep their independent UI/archive shape. */
export interface ListedInstance {
	instance: string;
	runRef?: string;
	agent: string;
	status: string;
	alive?: boolean;
	foreignOwner?: string;
	unread?: boolean;
	task?: string;
	timing?: string;
}

interface Target {
	instance: string;
	runRef?: string;
}

export interface CheckData extends Target {
	agent: string;
	status: string;
	preview: boolean;
	unread?: boolean;
	timing: string;
	foreignOwner?: string;
	lastError?: string;
	outputTruncated?: true;
	handledLocally?: true;
	localNotice?: string;
	report?: { origin: "subagent"; text: string };
	guidance?: string;
}

interface Results {
	subagent: Target & { agent: string; status: "running"; guidance: string };
	subagent_send: Target & { receipt: "queued" | "started" };
	subagent_abort: Target & { aborted: true; killed?: true; guidance: string };
	subagent_decide: Target & {
		decision: "keep" | "drop";
		history?: string;
		continuation?: string;
		guidance?: string;
	};
	subagent_check: CheckData;
	subagent_list: {
		instances: ListedInstance[];
		legacy: { blocked: { id: string; state: string }[]; unverified: boolean };
	};
}

type Tool = keyof Results;
const protocol = "subagent/v1";
const source = "subagent-extension";

type Result = {
	[K in Tool]: { kind: "tool_result"; tool: K; ok: true; data: Results[K] };
}[Tool];

type Failure = {
	kind: "tool_error";
	tool: Tool;
	ok: false;
	error: { code: string; message: string };
};

export class ToolFailure extends Error {
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

/** A check can successfully read a failed run. Its diagnostics are not an
 * executor failure or a verdict on the task. Only report.text is child prose. */
export function toolContent<K extends Tool>(tool: K, data: Results[K]) {
	const text = JSON.stringify({
		protocol, source, kind: "tool_result", origin: "plugin", tool, ok: true, data,
	});
	return [{ type: "text" as const, text }];
}

/** Pi uses the thrown message verbatim for a failed tool. Keep the original
 * exception as a local cause, never serialize the stack or arbitrary objects.
 * Called INSIDE execute: replacing the registered method would lose provenance. */
export async function withToolErrors<T>(tool: Tool, action: () => T | Promise<T>): Promise<T> {
	try {
		return await action();
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		const code = cause instanceof ToolFailure ? cause.code : "tool_execution_error";
		throw new Error(JSON.stringify({
			protocol, source, kind: "tool_error", origin: "plugin", tool, ok: false,
			error: { code, message },
		}), { cause });
	}
}

/** Parse just the outer document. Never reinterpret a report as another envelope. */
export function readToolContent(text: string): Result | Failure | undefined {
	try {
		const value = JSON.parse(text);
		if (value?.protocol !== protocol || value.source !== source) return;
		if (value.kind === "tool_error" && typeof value.error?.message === "string") return value;
		if (value.kind === "tool_result" && value.data && typeof value.data === "object") return value;
	} catch { /* Historical renders and host validation errors can be plain text. */ }
}
