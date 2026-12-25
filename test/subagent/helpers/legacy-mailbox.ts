import fs from "node:fs";
import path from "node:path";
import { META_FILE, type InstanceMeta } from "../../../mpep/subagent/mailbox/meta.ts";

/** The pre-dispatch-ID fixture used by the migration and run reference contracts. */
export function mailbox(dir: string, id: string, mainSession?: InstanceMeta["mainSession"], body = `body for ${id}`): void {
	const meta: InstanceMeta = {
		id, mainSession, sessionId: "child-session", agent: "test", task: "private legacy task",
		status: "kept", createdAt: 1, updatedAt: 1,
	};
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta));
	fs.writeFileSync(path.join(dir, "result.md"), body);
}
