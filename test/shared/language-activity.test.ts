import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  ExtensionAPI, ExtensionCommandContext, ExtensionContext, ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { Instance, InstancePool as Pool } from "../../mpep/subagent/pool.ts";

const root = join(import.meta.dirname, randomUUID());
Object.assign(process.env, { PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", HOME: root, USERPROFILE: root });
const { ExtensionRunner, SessionManager, createExtensionRuntime } = await import("@earendil-works/pi-coding-agent");
const { default: language } = await import("../../mpep/language/index.ts");
const { default: subagent } = await import("../../mpep/subagent/index.ts");
const { getLanguageMode, getLocale, reloadLanguageSettings, t } = await import("../../mpep/shared/i18n/index.ts");
const { InstancePool } = await import("../../mpep/subagent/pool.ts");
const { UnconfirmedPreflightStop } = await import("../../mpep/subagent/preflight/run.ts");
const { subagentActivityFor } = await import("../../mpep/shared/subagent-activity.ts");

// Exercise the real extension registrations, but never let the fixture acquire a lease,
// discover a role, publish a notification or pass an invented writer to the reaper.
function fixture(context: TestContext) {
  const cache = join(root, "mpep-cache");
  const settings = join(cache, "settings.json");
  const agents = join(cache, "subagent", "agents");
  const disk = { text: JSON.stringify({ language: "en", other: 42 }), writes: 0, fail: false };
  let staged: string | undefined;
  const read = fs.readFileSync;
  context.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === settings) return disk.text;
    if (args[0] === join(cache, "plugins.json")) return '{"version":1,"enabled":{"subagent":true}}';
    return read(...args);
  });
  context.mock.method(fs, "mkdirSync", () => undefined);
  context.mock.method(fs, "lstatSync", (path: string) => {
    assert.equal(path, agents);
    return { isDirectory: () => false };
  });
  context.mock.method(fs, "readdirSync", () => []);
  context.mock.method(fs, "writeFileSync", (path: string, contents: string) => {
    assert.ok(path.startsWith(`${settings}.`));
    if (disk.fail) throw new Error("simulated write failure");
    staged = contents;
  });
  context.mock.method(fs, "renameSync", (_from: string, to: string) => {
    assert.equal(to, settings);
    assert.ok(staged);
    disk.text = staged;
    disk.writes++;
  });
  context.mock.method(fs, "rmSync", () => { staged = undefined; });
  syncBuiltinESMExports();
  context.after(async () => {
    try { await shutdown("quit"); }
    finally {
      context.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
  reloadLanguageSettings();

  const pools: Pool[] = [];
  context.mock.method(InstancePool.prototype, "recoverFromDisk", function (this: Pool) {
    pools.push(this);
    return [];
  });
  context.mock.method(InstancePool.prototype, "retire", () => {});
  const manager = SessionManager.inMemory(root);
  const createRunner = () => new ExtensionRunner([], createExtensionRuntime(), root, manager, {} as ModelRegistry);
  const runner = createRunner();
  const events = new Map<string, ((event: object, ctx: ExtensionContext) => unknown)[]>();
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const pi = {
    registerTool() {},
    registerCommand(name: string, options: { handler: typeof command }) {
      if (name === "m-lgg") command = options.handler;
    },
    on(type: string, fn: (event: object, ctx: ExtensionContext) => unknown) {
      events.set(type, [...events.get(type) ?? [], fn]);
    },
  } as unknown as ExtensionAPI;
  const emit = async (type: string, reason: string) => {
    for (const fn of events.get(type) ?? []) await fn({ type, reason }, runner.createContext());
  };
  const start = async () => {
    await emit("session_start", "startup");
    return pools.at(-1)!;
  };
  const shutdown = (reason: string) => emit("session_shutdown", reason);
  language(pi);
  subagent(pi);

  const state = { idle: true, reloads: 0, notices: [] as string[] };
  const open = (select: (labels: string[]) => string | undefined | Promise<string | undefined>, host = runner) => {
    const ctx = Object.create(host.createCommandContext(), {
      hasUI: { value: true },
      isIdle: { value: () => state.idle },
      ui: { value: {
        select: (_title: string, labels: string[]) => select(labels),
        notify: (message: string) => state.notices.push(message),
      } },
      reload: { value: async () => { state.reloads++; } },
    });
    return command("", ctx);
  };
  return { disk, state, open, start, shutdown, runner, manager, createRunner, pools };
}

function localTask(pool: Pool) {
  const instance = {
    meta: { id: "sample", status: "running", dispatchId: "one" },
    delivery: { dispatchId: "one", cancel: new AbortController() },
  } as Instance;
  pool["instances"].set(instance.meta.id, instance);
  pool["leases"].set(instance, {} as never);
  return instance;
}

const chinese = (labels: string[]) => labels.find(label => label.endsWith("简体中文"));
const checked = (labels: string[]) => labels.find(label => label.startsWith("[x]"));

test("a dispatch starting inside the selector saves only; rebinds and another SDK load cannot publish it", async context => {
  const { disk, state, open, start, shutdown, pools } = fixture(context);
  const pool = await start();
  let task!: Instance;
  await open(labels => {
    task = localTask(pool);
    return chinese(labels);
  });
  assert.deepEqual(JSON.parse(disk.text), { language: "zh-CN", other: 42 });
  assert.equal(state.reloads, 0);
  assert.equal(getLanguageMode(), "en");
  assert.match(state.notices[0], /saved.*reload.*restart/i);
  assert.equal(pools.length, 1);

  task.meta.status = "awaiting_decision";
  assert.equal(await start(), pool);
  const loadAnotherCopy = () => language({ registerCommand() {} } as unknown as ExtensionAPI);
  loadAnotherCopy();
  await open(labels => {
    assert.equal(checked(labels), "[x] 简体中文");
    return undefined;
  });
  await open(checked);
  assert.equal(getLocale(), "en");
  assert.equal(disk.writes, 1);
  assert.equal(state.reloads, 0);
  assert.equal(state.notices.length, 1);

  await shutdown("reload");
  loadAnotherCopy();
  assert.equal(getLocale(), "zh-CN");
});

test("busy, cancelled and unchanged selections do nothing; a task finishing in the selector permits normal reload", async context => {
  const { disk, state, open, start } = fixture(context);
  const task = localTask(await start());
  state.idle = false;
  await open(() => assert.fail("busy selector"));
  state.idle = true;
  await open(labels => { state.idle = false; return chinese(labels); });
  state.idle = true;
  await open(checked);
  await open(() => undefined);
  assert.deepEqual(state.notices, [t("language.busy"), t("language.busy")]);
  assert.equal(disk.writes, 0);
  await open(labels => { task.meta.status = "kept"; return chinese(labels); });
  assert.equal(getLocale(), "zh-CN");
  assert.equal(state.reloads, 1);
});

test("a second selector cannot publish a deferred preference or overwrite it after a session switch", async context => {
  const { disk, state, open, start, manager } = fixture(context);
  const task = localTask(await start());
  await open(async labels => {
    await open(chinese);
    task.meta.status = "kept";
    return chinese(labels);
  });
  assert.equal(disk.writes, 1);
  assert.equal(state.reloads, 0);
  assert.equal(getLocale(), "en");
  await open(labels => {
    manager.newSession();
    return labels[0];
  });
  assert.equal(disk.writes, 1);
  assert.equal(state.reloads, 0);
});

test("a failed deferred write does not publish, claim success or request reload", async context => {
  const { disk, state, open, start } = fixture(context);
  localTask(await start());
  disk.fail = true;
  await open(chinese);
  assert.equal(getLocale(), "en");
  assert.deepEqual(state.notices, [t("language.saveFailed")]);
  assert.equal(state.reloads, 0);
  assert.equal(disk.writes, 0);
});

test("a different SDK sharing the manager and session ID never inherits the busy pool", async context => {
  const { state, open, start, createRunner } = fixture(context);
  localTask(await start());
  await open(chinese, createRunner());
  assert.equal(getLocale(), "zh-CN");
  assert.equal(state.reloads, 1);
});

test("only the current runner and real session see the probe, until pool replacement or shutdown", async context => {
  const { runner, manager, start, shutdown } = fixture(context);
  const check = subagentActivityFor(runner.createCommandContext());
  assert.equal(check(), "idle");
  const first = await start();
  localTask(first);
  assert.equal(check(), "active");
  const other = SessionManager.inMemory(root, { id: manager.getSessionId() });
  const sameId = Object.create(runner.createContext(), { sessionManager: { value: other } });
  assert.equal(subagentActivityFor(sameId)(), "idle");

  const originalId = manager.getSessionId();
  manager.newSession();
  assert.equal(check(), "stale");
  const second = await start();
  assert.notEqual(first, second);
  localTask(second);
  assert.equal(subagentActivityFor(runner.createContext())(), "active");
  manager.newSession({ id: originalId });
  assert.equal(check(), "idle"); // The first pool's probe must have been detached.
  localTask(await start());
  assert.equal(check(), "active");
  await shutdown("quit");
  assert.equal(check(), "idle");
});

test("a local dispatch stays protected through answer, approval, receipt and abort waits, not terminal bookkeeping", () => {
  const pool = new InstancePool("fixture");
  const task = localTask(pool);
  const delivery = task.delivery!;
  const client = {
    alive: true,
    hasConfirmedExit: () => assert.fail("the probe must not inspect a process"),
  } as unknown as NonNullable<Instance["client"]>;
  task.client = client;
  // An approval waits inside the same running dispatch without a special display flag.
  assert.equal(pool.hasActiveWork(), true);
  pool.setWaitingAnswer(task, delivery, true);
  assert.equal(pool.hasActiveWork(), true);
  pool.setWaitingAnswer(task, delivery, false);
  pool.setStartUnconfirmed(task, delivery, true);
  assert.equal(pool.hasActiveWork(), true);
  pool.setStartUnconfirmed(task, delivery, false);
  task.runPromise = Promise.resolve();
  for (const status of ["awaiting_decision", "kept", "recovered"] as const) {
    task.meta.status = status;
    assert.equal(pool.hasActiveWork(), false, status);
  }
  const aborts = pool["pendingAborts"];
  aborts.set(task, { phase: "stop", mailbox: "one", client });
  assert.equal(pool.hasActiveWork(), true);
  aborts.set(task, { phase: "final", meta: task.meta });
  assert.equal(pool.hasActiveWork(), false);
  aborts.delete(task);
  task.meta.status = "running";
  pool["leases"].delete(task);
  assert.equal(pool.hasActiveWork(), false, "a listing without a local lease is not our dispatch");
});

test("startup protection spans lease waits and cleanup that outlives a kept reservation", async () => {
  const pool = new InstancePool("fixture");
  const finishFirst = pool.trackLeaseWait();
  const finishSecond = pool.trackLeaseWait();
  finishFirst();
  assert.equal(pool.hasActiveWork(), true);
  finishSecond();
  assert.equal(pool.hasActiveWork(), false);

  const task = localTask(pool);
  task.meta.status = "kept";
  const finish = pool.trackStartup(task, Promise.resolve());
  assert.equal(pool.hasActiveWork(), true);
  let retries = 0;
  const cleanup = new UnconfirmedPreflightStop([], "fixture", async () => { retries++; });
  pool.retainPreflightCleanup(task, cleanup);
  finish();
  assert.equal(pool.hasActiveWork(), true);
  assert.equal(retries, 0, "checking activity must not retry cleanup");
  await pool.retryPreflightCleanup(task);
  assert.equal(pool.hasActiveWork(), false);

  const client = { stopAndConfirm: async () => { throw new Error("unconfirmed"); } } as unknown as NonNullable<Instance["client"]>;
  task.client = client;
  await assert.rejects(pool.stopStartupClient(client), /unconfirmed/);
  assert.equal(pool.hasActiveWork(), true);
  task.client = undefined;
  assert.equal(pool.hasActiveWork(), false);
});
