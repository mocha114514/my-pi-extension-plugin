import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// A runner can share its manager with another SDK instance. Conversely, the same
// manager can switch sessions while a language selector is open. Snapshot both.
function session(ctx: ExtensionContext) {
  const runner = ctx.modelRegistry;
  const manager = ctx.sessionManager;
  if (!runner || !manager) return;
  const file = manager.getSessionFile();
  return { runner, manager, id: manager.getSessionId(), file, cwd: file ? undefined : ctx.cwd };
}

type Session = NonNullable<ReturnType<typeof session>>;
type Probe = { scope: Session; active: () => boolean };

function matches(a: Session, b: Session): boolean {
  return a.runner === b.runner && a.manager === b.manager && a.id === b.id && a.file === b.file && a.cwd === b.cwd;
}

// Pi can evaluate this module separately for each plugin. Never enumerate runners
// or make a language query initialize a pool, recover a lease or inspect a process.
const slot = Symbol.for("mpep.subagent-activity.v1");
const host = globalThis as typeof globalThis & { [slot]?: WeakMap<object, Set<Probe>> };
const probes = host[slot] ??= new WeakMap<object, Set<Probe>>();

export function registerSubagentActivity(ctx: ExtensionContext, active: () => boolean): () => void {
  const scope = session(ctx);
  if (!scope) return () => {};
  const entries = probes.get(scope.runner) ?? new Set<Probe>();
  probes.set(scope.runner, entries);
  const entry = { scope, active };
  entries.add(entry);
  return () => { entries.delete(entry); };
}

/** Capture the selector's owner now, but look up its current probes only on confirmation. */
export function subagentActivityFor(ctx: ExtensionContext): () => "active" | "idle" | "stale" {
  const opened = session(ctx);
  return () => {
    let current: Session | undefined;
    try { current = session(ctx); }
    catch { return "stale"; } // Pi invalidates context getters on runner disposal.
    if (!opened || !current) return opened === current ? "idle" : "stale";
    if (!matches(opened, current)) return "stale";
    for (const probe of probes.get(current.runner) ?? []) {
      if (matches(probe.scope, current) && probe.active()) return "active";
    }
    return "idle";
  };
}
