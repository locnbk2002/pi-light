// Process-global coordination shared by the orchestrator extension (index.ts)
// and the child completion extension (subagent-done.ts). Both are loaded into
// the same pi process, but as separate extension modules. A Set is used instead
// of a scalar count so stale closures from /reload can only remove their own ids.

const ACTIVE_SUBAGENT_IDS_KEY = Symbol.for("pi-herdr-subagents/active-subagent-ids");

function getActiveSubagentIds(): Set<string> {
  let ids = (globalThis as any)[ACTIVE_SUBAGENT_IDS_KEY] as Set<string> | undefined;
  if (!(ids instanceof Set)) {
    ids = new Set<string>();
    (globalThis as any)[ACTIVE_SUBAGENT_IDS_KEY] = ids;
  }
  return ids;
}

const LISTENERS_KEY = Symbol.for("pi-herdr-subagents/active-subagent-listeners");

function getListeners(): Set<() => void> {
  let listeners = (globalThis as any)[LISTENERS_KEY] as Set<() => void> | undefined;
  if (!(listeners instanceof Set)) {
    listeners = new Set();
    (globalThis as any)[LISTENERS_KEY] = listeners;
  }
  return listeners;
}

function notify(): void {
  for (const listener of getListeners()) {
    try {
      listener();
    } catch {}
  }
}

/** Call `listener` whenever the nested-subagent count changes; returns an unsubscribe. */
export function onActiveSubagentsChange(listener: () => void): () => void {
  getListeners().add(listener);
  return () => void getListeners().delete(listener);
}

/** Return the number of nested subagents currently watched by this pi process. */
export function getActiveSubagentCount(): number {
  return getActiveSubagentIds().size;
}

/** Mark one nested subagent as active. */
export function markSubagentActive(id: string): void {
  const ids = getActiveSubagentIds();
  const before = ids.size;
  ids.add(id);
  if (ids.size !== before) notify();
}

/** Mark one nested subagent as settled or abandoned. */
export function markSubagentInactive(id: string): void {
  if (getActiveSubagentIds().delete(id)) notify();
}

/** Test seam: clear all process-global active-subagent state. */
export function clearActiveSubagents(): void {
  const had = getActiveSubagentIds().size > 0;
  getActiveSubagentIds().clear();
  if (had) notify();
}
