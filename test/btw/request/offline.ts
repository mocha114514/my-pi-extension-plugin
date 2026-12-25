import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import child from "node:child_process";
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { join, resolve, sep } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

/** Install before importing Pi or any factory. Nothing in this process needs a
 * real project, discovery, credentials, a listener, a child, or a media file. */
export function isolate(t: TestContext) {
    const root = process.cwd();
    const dir = join(root, "vb-test", `btw-compat-${randomUUID()}`);
    const env = process.env;
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false", JITI_INTEROP_DEFAULT: "false",
    };
    const state = { models: "{}", network: 0, tips: false };
    const tips = join(dir, "mpep-cache", "tips");
    const missing = () => { throw Object.assign(new Error("Offline"), { code: "ENOENT" }); };
    const patch = (target: object, name: string, fn: (...args: never[]) => unknown) => {
        t.mock.method(target as Record<string, () => unknown>, name, fn as () => unknown);
    };
    t.after(() => {
        t.mock.restoreAll();
        process.env = env;
        syncBuiltinESMExports();
    });
    patch(process, "cwd", () => dir);
    patch(os, "homedir", () => dir);
    patch(os, "hostname", () => "offline");
    patch(os, "userInfo", () => ({ username: "fixture", homedir: dir }));
    const write = process.stderr.write.bind(process.stderr);
    patch(process.stderr, "write", (value: string) => value === "\x07" || write(value));
    for (const key of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) {
        patch(child, key, missing);
    }
    patch(net.Socket.prototype, "connect", () => { state.network++; return missing(); });
    patch(net.Server.prototype, "listen", missing);
    patch(globalThis, "fetch", async () => { state.network++; return missing(); });

    const read = fs.readFileSync;
    const list = fs.readdirSync;
    const path = (p: fs.PathLike) => resolve(root, (p instanceof URL ? fileURLToPath(p) : String(p)).replace(/^\\\\\?\\/, ""));
    const library = (p: string) => p.startsWith(join(root, "node_modules") + sep);
    const contents = (p: fs.PathLike, options?: BufferEncoding) => {
        const name = path(p);
        if (state.tips && name === join(tips, "tips.md")) return "- Synthetic tip only";
        if (name === join(dir, "models.json")) return options ? state.models : Buffer.from(state.models);
        if (library(name) || name === join(root, "package.json") || (name.startsWith(join(root, "mpep") + sep) &&
            /(?:\.[mc]?[jt]s|[\\/](?:package|registry)\.json)$/.test(name))) return options ? read(name, options) : read(name);
        return missing();
    };
    patch(fs, "readFileSync", contents);
    patch(promises, "readFile", async (...args: Parameters<typeof contents>) => contents(...args));
    patch(fs, "readdirSync", (p: fs.PathLike) => {
        if (state.tips && path(p) === tips) return [{ name: "tips.md", isFile: () => true }];
        return library(path(p)) ? list(p) : [];
    });
    patch(promises, "readdir", async () => []);
    for (const key of ["mkdirSync", "writeFileSync", "copyFileSync"]) patch(fs, key, () => undefined);
    for (const key of ["createWriteStream", "appendFileSync", "rmSync", "renameSync", "unlinkSync"]) patch(fs, key, missing);
    patch(promises, "mkdir", async () => undefined);
    for (const key of ["writeFile", "open", "rm", "unlink", "rename", "appendFile"]) patch(promises, key, async () => missing());
    syncBuiltinESMExports();
    return { root, dir, state };
}

export type Frame = { type: string; [key: string]: unknown };

/** Only the SDK's physical socket is replaced. Its serialized send is an
 * independent oracle, never evidence supplied to the snapshot layer. */
export class Socket extends EventEmitter {
    readonly platformSocket = this;
    readyState = 0;

    constructor(private readonly respond: (body: string) => Frame[]) {
        super();
        queueMicrotask(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.emit("open");
        });
    }

    send(body: string) {
        for (const frame of this.respond(body)) this.emit("message", JSON.stringify(frame), false);
    }

    close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close", code, "");
    }

    terminate() { this.close(1006); }
}
