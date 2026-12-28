import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

// Fork this fixture with the same loader as the root test script, never a Pi host.
// Both windows run the real manager command, but no managed extension is loaded.
const worker = process.argv[2] === "--manager-window" && !!process.send;
const root = worker ? process.argv[3] : fs.mkdtempSync(join(tmpdir(), "mpep-manager-"));
if (!worker) after(() => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1", LANGUAGE: "en", LC_ALL: "en",
});
const { getCacheDir } = await import("../../mpep/shared/paths.ts");
const { default: register } = await import("../../mpep/manager/index.ts");
const {
  readShortcutHintMode,
  writePluginStates,
  writeShortcutHintMode,
} = await import("../../mpep/manager/preferences.ts");
const cache = join(root, "mpep-cache");
assert.equal(getCacheDir(), cache);
const file = join(cache, "plugins.json");
const markers = () => fs.readdirSync(cache).filter(name => name.startsWith("plugins.json.pending"));

// Neither the parent nor either real test writer looks up any process. By default
// every other PID looks live, including a PID reused since a previous crash.
const peerPid = process.pid === 12345 ? 12346 : 12345;
const probeErrors = new Map<number, string>();
const probes: number[] = [];
const originalKill = process.kill;
process.kill = (pid, signal) => {
  assert.equal(signal, 0);
  probes.push(pid);
  const code = probeErrors.get(pid);
  if (code) throw Object.assign(new Error(code), { code });
  return true;
};
if (!worker) after(() => { process.kill = originalKill; });

function stagePeer(t: TestContext, pid: number, text: string) {
  const name = `plugins.json.pending.${pid}.${randomUUID().replaceAll("-", "")}`;
  const path = join(cache, name);
  fs.writeFileSync(path, text, { flag: "wx" });
  t.after(() => {
    probeErrors.delete(pid);
    fs.rmSync(path, { force: true });
  });
  return { name, path };
}

const initial = { version: 1, enabled: { tps: true, statusline: true, future: false }, other: { retained: 42 } };
const read = () => fs.readFileSync(file, "utf8");

let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
register({
  on() {},
  registerCommand(_name: string, options: { handler: typeof command }) { command = options.handler; },
} as unknown as ExtensionAPI);

// TUI errors can contain paths or configuration text. Only send known categories over IPC.
function failureCategory(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.includes("EBUSY: cannot confirm exclusive write access")) return "claim-busy";
  const code = /\b(EACCES|EBUSY|EEXIST|EIO|EMFILE|ENFILE|ENOENT|ENOSPC|EPERM|EROFS):/.exec(message);
  if (code) return code[1];
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "other";
}

async function invoke(args: string) {
  const notices: string[] = [];
  await command(args, {
    mode: "tui",
    hasUI: true,
    ui: {
      notify(text: string, kind: string) {
        notices.push(worker && kind === "error" ? `error:${failureCategory(text)}` : kind);
      },
    },
  } as unknown as ExtensionCommandContext);
  return notices;
}

async function openWindow(t: TestContext) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL(import.meta.url), ["--manager-window", root], {
    env, windowsHide: true, timeout: 60_000,
    execArgv: ["--import", "./test/test-loader-env.mjs", "--import", "jiti/register"],
  });
  const closed = new AbortController();
  const exited = once(child, "exit").then(() => closed.abort());
  t.after(async () => {
    if (child.connected) child.disconnect();
    await exited;
  });
  const receive = async (step: string) => {
    try {
      return (await once(child, "message", { signal: closed.signal }))[0];
    } catch (error) {
      if (!closed.signal.aborted) throw error;
      const status = child.signalCode ?? child.exitCode;
      throw new Error(`${step}: worker exited (${status}) before replying; cause unknown`, { cause: error });
    }
  };
  assert.equal(await receive("startup"), "ready");
  return async (phase: string, args: string) => {
    const step = `${phase}: ${args}`;
    const result = receive(step);
    child.send(args);
    const reply = await result;
    if (!Array.isArray(reply)) assert.fail(`${step}: command threw (${reply.exception})`);
    assert.deepEqual(reply, ["info"], `${step}: notifications ${JSON.stringify(reply)}`);
  };
}

if (worker) {
  process.on("message", async (args: string) => {
    // A rejected command must fail the parent assertion, not just close its IPC channel.
    const reply = await invoke(args).catch((error: unknown) => ({ exception: failureCategory(error) }));
    process.send!(reply);
  });
  process.send!("ready");
} else {
  fs.mkdirSync(cache);

  test("the merge reads under the exclusive claim even when creating preferences for the first time", t => {
    const original = fs.readFileSync;
    const claims: string[][] = [];
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === file) claims.push(markers());
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      writePluginStates({ tps: false });
      writePluginStates({ statusline: false });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(claims.length, 2);
    for (const names of claims) {
      assert.equal(names.length, 1);
      assert.ok(names[0].startsWith(`plugins.json.pending.${process.pid}.`));
    }
    assert.notEqual(claims[0][0], claims[1][0]);
    assert.deepEqual(markers(), []);
    assert.deepEqual(JSON.parse(read()), { version: 1, enabled: { tps: false, statusline: false } });
  });

  test("shortcut hints round-trip independently of plugin switches under the same write claim", t => {
    fs.writeFileSync(file, JSON.stringify(initial));
    assert.equal(readShortcutHintMode(), "auto");
    writeShortcutHintMode("never");
    assert.deepEqual(JSON.parse(read()), { ...initial, shortcutHintMode: "never" });

    writePluginStates({ tps: false });
    assert.equal(readShortcutHintMode(), "never");
    writeShortcutHintMode("always");
    assert.equal(readShortcutHintMode(), "always");
    assert.deepEqual(JSON.parse(read()), {
      ...initial, enabled: { ...initial.enabled, tps: false }, shortcutHintMode: "always",
    });

    const before = read();
    const peer = stagePeer(t, peerPid, "other writer");
    assert.throws(() => writeShortcutHintMode("auto"), /EBUSY/);
    assert.equal(read(), before);
    assert.deepEqual(markers(), [peer.name]);
  });

  test("two independent manager windows preserve both changes, sequentially and concurrently", async t => {
    const [a, b] = await Promise.all([openWindow(t), openWindow(t)]);
    const expected = { ...initial, enabled: { ...initial.enabled, tps: false, statusline: false } };
    fs.writeFileSync(file, JSON.stringify(initial));
    await a("sequential", "disable tps");
    await b("sequential", "disable statusline");
    assert.deepEqual(JSON.parse(read()), expected);

    // Only dispatch the requests together. Never pause or patch either writer's I/O.
    for (let round = 0; round < 4; round++) {
      fs.writeFileSync(file, JSON.stringify(initial));
      const phase = `concurrent round ${round + 1}/4`;
      await Promise.all([a(phase, "disable tps"), b(phase, "disable statusline")]);
      assert.deepEqual(JSON.parse(read()), expected, `${phase}: merged preferences`);
    }
    await a("same key", "enable tps");
    assert.equal(JSON.parse(read()).enabled.tps, true);
    await b("same key", "disable tps");
    assert.deepEqual(JSON.parse(read()), expected);
    assert.deepEqual(fs.readdirSync(cache), ["plugins.json"]);
  });

  test("a late writer withdraws before backing off, then merges the earlier commit", async t => {
    fs.writeFileSync(file, JSON.stringify(initial));
    const earlier = { ...initial, enabled: { ...initial.enabled, tps: false } };
    const peer = stagePeer(t, peerPid, JSON.stringify(earlier));
    const attempts: string[] = [];
    const scan = fs.readdirSync;
    t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === cache) {
        const ours = scan(cache).filter(name => name.startsWith(`plugins.json.pending.${process.pid}.`));
        assert.equal(ours.length, 1);
        attempts.push(ours[0]);
      }
      return scan(...args);
    });
    // Model a peer which already passed its scan and publishes while we wait.
    t.mock.method(Atomics, "wait", () => {
      assert.deepEqual(scan(cache).filter(name => name !== "plugins.json"), [peer.name]);
      fs.renameSync(peer.path, file);
      return "timed-out";
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await invoke("disable statusline"), ["info"]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0], attempts[1]);
    assert.deepEqual(JSON.parse(read()).enabled, { ...earlier.enabled, statusline: false });
    assert.deepEqual(markers(), []);
  });

  for (const state of ["live or reused", "same PID", "permission denied", "unknown error"] as const) {
    test(`unresolved writer (${state}) prevents success and keeps its own file`, async t => {
      const before = JSON.stringify(initial);
      fs.writeFileSync(file, before);
      const pid = state === "same PID" ? process.pid : peerPid;
      const peer = stagePeer(t, pid, "other writer");
      if (state === "permission denied") probeErrors.set(pid, "EPERM");
      if (state === "unknown error") probeErrors.set(pid, "EINVAL");
      probes.length = 0;
      assert.deepEqual(await invoke("disable tps"), ["error"]);
      assert.equal(probes.length > 0, state !== "same PID");
      assert.equal(read(), before);
      assert.deepEqual(markers(), [peer.name]);
      assert.equal(fs.readFileSync(peer.path, "utf8"), "other writer");
    });
  }

  test("only a confirmed absent PID allows a crash remnant to be ignored, never removed", async t => {
    fs.writeFileSync(file, JSON.stringify(initial));
    const peer = stagePeer(t, peerPid, "incomplete");
    probeErrors.set(peerPid, "ESRCH");
    probes.length = 0;
    assert.deepEqual(await invoke("disable tps"), ["info"]);
    assert.deepEqual(probes, [peerPid]);
    assert.equal(JSON.parse(read()).enabled.tps, false);
    assert.deepEqual(markers(), [peer.name]);
    assert.equal(fs.readFileSync(peer.path, "utf8"), "incomplete");
  });

  test("an unreadable directory never grants permission to publish", async t => {
    const before = JSON.stringify(initial);
    fs.writeFileSync(file, before);
    t.mock.method(fs, "readdirSync", () => { throw new Error("simulated scan failure"); });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await invoke("disable tps"), ["error"]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(read(), before);
    assert.deepEqual(markers(), []);
  });

  test("validation and replacement failures preserve the original and release only our staging file", async t => {
    const invalid = '{"version":1,"enabled":{"tps":"false"}}';
    fs.writeFileSync(file, invalid);
    assert.throws(() => writePluginStates({ tps: false }));
    assert.throws(() => writeShortcutHintMode("never"));
    assert.equal(read(), invalid);
    assert.deepEqual(markers(), []);

    const before = JSON.stringify(initial);
    fs.writeFileSync(file, before);
    t.mock.method(fs, "renameSync", () => { throw new Error("simulated rename failure"); });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await invoke("disable tps"), ["error"]);
      assert.equal(read(), before);
      assert.deepEqual(markers(), []);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await invoke("disable tps"), ["info"]);
    assert.equal(JSON.parse(read()).enabled.tps, false);
  });
}
