import type { DeleteApprovalRequest } from "../shared/delete-approval.ts";
import { t } from "../shared/i18n/index.ts";
import type { DeleteApprovalPrompt } from "./panel.ts";

type Fields = Record<string, unknown>;
const commandKeys = ["command", "cmd", "script"];

/** Keep user-supplied text visible without allowing it to control the terminal. */
export function visible(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, char =>
		`\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function record(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function directory(fields: Fields, fallback: string, properties?: Fields): string {
	// Prefer the actual tool's declared keys. With no property schema, retain
	// the conventional names used by the detector, without losing the raw input.
	for (const key of ["cwd", "workdir", "working_directory"]) {
		if (properties && !Object.hasOwn(properties, key)) continue;
		const value = fields[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return fallback;
}

/** Presentation only: never rewrite the tool input or the supervisor's wire request. */
export function describeRequest(
	request: DeleteApprovalRequest,
	sessionDir: string,
	tool?: { sourceInfo?: { source: string }; parameters?: unknown },
): Pick<DeleteApprovalPrompt, "body" | "operationLines"> {
	const input = request.arguments;
	const source = tool?.sourceInfo?.source;
	const properties = record(record(tool?.parameters)?.properties);
	// Pi 1.11's built-in shells take ctx.cwd, not optional fields left by
	// argument validation. An extension can replace a shell under the same name.
	const native = (request.toolName === "bash" || request.toolName === "powershell") &&
		(source === "builtin" || source === undefined);
	const cwd = native ? sessionDir : directory(input, sessionDir, properties);
	const lines: string[] = [];
	const operationLines = new Set<number>();
	const add = (text: string, operation = false) => {
		for (const line of visible(text).split("\n")) {
			if (operation) operationLines.add(lines.length);
			lines.push(line);
		}
	};
	add(t("deleteGuard.tool", { name: request.toolName }));
	add(t("deleteGuard.cwd", { path: cwd }));
	add(t("deleteGuard.rules", { rules: request.reasons.join(", ") }));
	add("");

	const other = { ...input };
	if (Array.isArray(input.commands) && input.commands.length && !native) {
		// Keep actual line breaks for reading. The full structured arguments
		// below also preserve keys, item boundaries, options and nested values.
		const addCommands = (fields: Fields) => {
			for (const key of commandKeys) {
				const value = fields[key];
				if (typeof value === "string") add(value, true);
			}
		};
		addCommands(input);
		const itemSchema = record(record(properties?.commands)?.items);
		const itemProperties = record(itemSchema?.properties);
		for (const [index, item] of input.commands.entries()) {
			const fields = record(item) ?? {};
			const path = directory(fields, cwd, itemProperties);
			add(`[${index + 1}] ${t("deleteGuard.cwd", { path })}`);
			if (typeof item === "string") add(item, true);
			else addCommands(fields);
		}
	} else {
		const operation = native && typeof input.command === "string" ? input.command : request.command;
		add(operation, true);
		// Only deduplicate a scalar that was already displayed verbatim.
		const shown = commandKeys.find(key => input[key] === operation);
		if (shown) delete other[shown];
	}
	if (Object.keys(other).length) {
		add("");
		add(t("deleteGuard.arguments"));
		add(JSON.stringify(other, null, 2), true);
	}
	add("");
	add(t("deleteGuard.hint"));
	return { body: lines.join("\n"), operationLines };
}
