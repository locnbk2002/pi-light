import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { spawn } from "node:child_process";
import { startHeartbeat, watchParentProcess, type HeartbeatTimers } from "../src/heartbeat.ts";
import { HEARTBEAT_MS } from "../src/limits.ts";
import {
  watchSubagent,
  type LivenessDeps,
  type RunningSubagent,
  type SubagentOutcome,
} from "../src/watcher.ts";

const roots: string[] = [];
const timers: Array<ReturnType<typeof setInterval>> = [];
afterEach(() => {
  while (timers.length) clearInterval(timers.pop()!);
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "heartbeat-"));
  roots.push(dir);
  return dir;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("heartbeat writer", () => {
  it("rewrites every HEARTBEAT_MS with runId; lastActivityAt changes only on touch", () => {
    const file = join(tempDir(), "s.jsonl.heartbeat");
    let clock = 1_000;
    let tick: (() => void) | null = null;
    let intervalMs = 0;
    const fakeTimers: HeartbeatTimers = {
      setInterval(fn, ms) {
        tick = fn;
        intervalMs = ms;
        return 1;
      },
      clearInterval() {
        tick = null;
      },
    };
    const hb = startHeartbeat(file, "run-1", () => clock, fakeTimers);
    assert.equal(intervalMs, HEARTBEAT_MS);
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(
      { runId: read().runId, at: read().at, lastActivityAt: read().lastActivityAt },
      { runId: "run-1", at: 1_000, lastActivityAt: 1_000 },
    );

    clock += HEARTBEAT_MS;
    tick!();
    assert.equal(read().at, 1_000 + HEARTBEAT_MS);
    assert.equal(read().lastActivityAt, 1_000, "a plain beat does not count as activity");

    clock += 1;
    hb.touch({ kind: "tool_start", tool: "bash" });
    clock += HEARTBEAT_MS;
    tick!();
    assert.equal(read().lastActivityAt, 1_000 + HEARTBEAT_MS + 1);
    assert.equal(read().tool, "bash");
    assert.equal(read().pid, process.pid);

    hb.stop();
    assert.equal(tick, null);
  });

  it("publishes a busy change at once, without waiting for the periodic beat", () => {
    const file = join(tempDir(), "s.jsonl.heartbeat");
    const noop: HeartbeatTimers = { setInterval: () => 1, clearInterval: () => {} };
    let busy = false;
    let clock = 1;
    const hb = startHeartbeat(file, "run-1", () => clock, noop, HEARTBEAT_MS, undefined, () => busy);
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    assert.equal(read().busy, false);
    clock = 2;
    busy = true;
    hb.touch({ kind: "agent_start" });
    assert.deepEqual([read().busy, read().at], [true, 2], "a touch that changes busy writes now");
    clock = 3;
    hb.touch({ kind: "stream" });
    assert.equal(read().at, 2, "activity without a busy change waits for the beat");
    busy = false;
    hb.syncBusy();
    assert.deepEqual([read().busy, read().at], [false, 3], "syncBusy publishes a change from outside the agent loop");
  });

  it("restarting work just before the idle deadline is published in time (writer + watcher)", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    const noop: HeartbeatTimers = { setInterval: () => 1, clearInterval: () => {} };
    let busy = false;
    let at = 0;
    // No periodic beats: only the immediate publish can tell the watcher the child is busy again.
    const hb = startHeartbeat(`${running.sessionFile}.heartbeat`, "run-1", () => ++at, noop, HEARTBEAT_MS, undefined, () => busy);
    const { outcome, abort, calls } = watch(running, { idleStopMs: 400 }, { now: 0 });
    await sleep(60);
    busy = true;
    hb.touch({ kind: "agent_start" });
    assert.equal(await settledWithin(outcome, 400), "pending", "the child that resumed work is not stopped");
    assert.equal(calls.kill, 0);
    abort.abort();
    assert.equal((await outcome).kind, "cancelled");
  });

  it("reports busy only when the child supplies the probe", () => {
    const dir = tempDir();
    const noop: HeartbeatTimers = { setInterval: () => 1, clearInterval: () => {} };
    const plain = join(dir, "a.heartbeat");
    startHeartbeat(plain, "run-1", () => 1, noop);
    assert.equal("busy" in JSON.parse(readFileSync(plain, "utf8")), false);
    const probed = join(dir, "b.heartbeat");
    startHeartbeat(probed, "run-1", () => 1, noop, HEARTBEAT_MS, undefined, () => false);
    assert.equal(JSON.parse(readFileSync(probed, "utf8")).busy, false);
  });
});

// ── watcher liveness (fake clock: each liveness tick advances it by POLL) ──

const POLL = 10;

function makeRun(dir: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
  const sessionFile = join(dir, "child.jsonl");
  writeFileSync(sessionFile, "");
  return {
    id: "run-1",
    name: "Worker",
    task: "t",
    paneId: "headless:run-1",
    startTime: 0,
    sessionFile,
    launchScriptFile: join(dir, "x.sh"),
    interactive: false,
    autoExit: true,
    ...overrides,
  };
}

function watch(
  running: RunningSubagent,
  liveness: Partial<LivenessDeps>,
  clock: { now: number; jumpOnce?: number },
) {
  const abort = new AbortController();
  const calls = { stall: 0, interrupt: 0, kill: 0 };
  const outcome = watchSubagent(running, {
    client: {
      paneGet: async () => ({ pane_id: running.paneId }),
      paneRead: async () => "",
      paneList: async () => [{ pane_id: running.paneId }],
    },
    stream: { watch: () => () => {}, onReconcile: () => () => {} },
    signal: abort.signal,
    pollIntervalMs: POLL,
    now: () => {
      clock.now += POLL;
      if (clock.jumpOnce) {
        clock.now += clock.jumpOnce;
        clock.jumpOnce = 0;
      }
      return clock.now;
    },
    liveness: {
      heartbeatFile: `${running.sessionFile}.heartbeat`,
      deadAfterMs: 100_000,
      firstBeatMs: 100_000,
      stallWarnMs: 100_000,
      maxRunMs: 100_000,
      idleStopMs: 100_000,
      timeoutGraceMs: 20,
      exemptFromMaxRun: false,
      exemptFromIdleStop: false,
      onStall: () => void (calls.stall += 1),
      interrupt: () => void (calls.interrupt += 1),
      kill: () => void (calls.kill += 1),
      ...liveness,
    },
  });
  return { outcome, abort, calls };
}

/** Child heartbeat writer stand-in: a fresh `at` every 5 real ms. */
function beat(file: string, runId: string, lastActivityAt = 0, busy?: () => boolean): void {
  let at = 0;
  const handle = setInterval(() => {
    at += 1;
    const record: Record<string, unknown> = { runId, pid: 1, at, lastActivityAt, turn: 0, tool: null };
    if (busy) record.busy = busy();
    writeFileSync(file, JSON.stringify(record));
  }, 5);
  timers.push(handle);
}

async function settledWithin(outcome: Promise<SubagentOutcome>, ms: number): Promise<SubagentOutcome | "pending"> {
  return Promise.race([outcome, sleep(ms).then(() => "pending" as const)]);
}

describe("watcher liveness", () => {
  it("a stale heartbeat of this run → crashed with the reason", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    writeFileSync(`${running.sessionFile}.heartbeat`, JSON.stringify({ runId: "run-1", at: 1 }));
    const { outcome } = watch(running, { deadAfterMs: 100 }, { now: 0 });
    const result = await settledWithin(outcome, 2_000);
    assert.notEqual(result, "pending");
    assert.equal((result as SubagentOutcome).kind, "crashed");
    assert.match((result as any).reason, /no heartbeat/);
  });

  it("fix 6: a dead heartbeat stops the run (kill settles) before crashed is reported", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    writeFileSync(`${running.sessionFile}.heartbeat`, JSON.stringify({ runId: "run-1", at: 1 }));
    let killed = false;
    let killedBeforeOutcome = false;
    const { outcome } = watch(
      running,
      {
        deadAfterMs: 100,
        kill: async () => {
          await sleep(30);
          killed = true;
        },
      },
      { now: 0 },
    );
    void outcome.then(() => (killedBeforeOutcome = killed));
    const result = await settledWithin(outcome, 2_000);
    assert.equal((result as SubagentOutcome).kind, "crashed");
    assert.equal(killedBeforeOutcome, true, "ownership is released only after the kill completed");
  });

  it("fix 6: the first beat gets firstBeatMs, later beats deadAfterMs", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    const { outcome, abort } = watch(running, { deadAfterMs: 100, firstBeatMs: 100_000 }, { now: 0 });
    assert.equal(await settledWithin(outcome, 300), "pending", "a slow start is not a dead child");
    writeFileSync(`${running.sessionFile}.heartbeat`, JSON.stringify({ runId: "run-1", at: 1 }));
    const result = await settledWithin(outcome, 2_000);
    assert.equal((result as SubagentOutcome).kind, "crashed", "after the first beat the normal window applies");
    abort.abort();
  });

  it("a stale foreign heartbeat does not crash a resumed run that beats", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    const file = `${running.sessionFile}.heartbeat`;
    writeFileSync(file, JSON.stringify({ runId: "previous-run", at: 1 }));
    const { outcome, abort } = watch(running, { deadAfterMs: 100 }, { now: 0 });
    await sleep(40); // the resumed child starts beating within the grace
    beat(file, "run-1");
    assert.equal(await settledWithin(outcome, 300), "pending");
    abort.abort();
    assert.equal((await outcome).kind, "cancelled");
  });

  it("idle but alive → exactly one stall notice and no outcome", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    beat(`${running.sessionFile}.heartbeat`, "run-1", 0);
    const { outcome, abort, calls } = watch(running, { stallWarnMs: 50 }, { now: 0 });
    assert.equal(await settledWithin(outcome, 300), "pending");
    assert.equal(calls.stall, 1);
    abort.abort();
    assert.equal((await outcome).kind, "cancelled");
  });

  it("timed-out at maxRunMs: interrupt, grace, kill", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    beat(`${running.sessionFile}.heartbeat`, "run-1");
    const { outcome, calls } = watch(running, { maxRunMs: 100 }, { now: 0 });
    const result = await settledWithin(outcome, 2_000);
    assert.equal((result as SubagentOutcome).kind, "timed-out");
    assert.ok((result as any).elapsedMs > 100);
    assert.equal(calls.interrupt, 1);
    assert.equal(calls.kill, 1);
  });

  it("a 10-minute tick gap (suspend) neither crashes nor times out, and extends the deadline", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    beat(`${running.sessionFile}.heartbeat`, "run-1");
    const clock = { now: 0, jumpOnce: 0 };
    const { outcome } = watch(running, { deadAfterMs: 100, maxRunMs: 200 }, clock);
    await sleep(30);
    clock.jumpOnce = 600_000;
    const result = await settledWithin(outcome, 3_000);
    assert.equal((result as SubagentOutcome).kind, "timed-out", "the run still ends at its own deadline");
    assert.ok((result as any).elapsedMs < 1_000, "suspended time is not charged to the run");
  });

  it("an idle child (busy: false) is stopped after idleStopMs with the idle outcome", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    writeFileSync(running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error" } }) + "\n");
    beat(`${running.sessionFile}.heartbeat`, "run-1", 0, () => false);
    const { outcome, calls } = watch(running, { idleStopMs: 100 }, { now: 0 });
    const result = await settledWithin(outcome, 2_000);
    assert.equal((result as SubagentOutcome).kind, "idle");
    assert.ok((result as any).idleMs > 100);
    assert.equal(calls.kill, 1, "the idle child is stopped before the outcome is reported");
    assert.equal(calls.interrupt, 0, "there is no running turn to interrupt");
  });

  it("a busy child is never stopped for idleness, and becoming busy resets the idle clock", async () => {
    const dir = tempDir();
    const running = makeRun(dir);
    let busy = true;
    beat(`${running.sessionFile}.heartbeat`, "run-1", 0, () => busy);
    const { outcome, abort, calls } = watch(running, { idleStopMs: 200 }, { now: 0 });
    assert.equal(await settledWithin(outcome, 300), "pending");
    busy = false;
    await sleep(60);
    busy = true;
    assert.equal(await settledWithin(outcome, 300), "pending", "a short idle stretch is forgiven once work resumes");
    assert.equal(calls.kill, 0);
    abort.abort();
    assert.equal((await outcome).kind, "cancelled");
  });

  it("a heartbeat without busy (older child) and an exempt child are never stopped for idleness", async () => {
    for (const [busy, exempt] of [[undefined, false], [() => false, true]] as const) {
      const dir = tempDir();
      const running = makeRun(dir);
      beat(`${running.sessionFile}.heartbeat`, "run-1", 0, busy);
      const { outcome, abort, calls } = watch(running, { idleStopMs: 30, exemptFromIdleStop: exempt }, { now: 0 });
      assert.equal(await settledWithin(outcome, 300), "pending");
      assert.equal(calls.kill, 0);
      abort.abort();
      await outcome;
    }
  });

  it("interactive children are exempt from the run limit", async () => {
    const dir = tempDir();
    const running = makeRun(dir, { interactive: true });
    beat(`${running.sessionFile}.heartbeat`, "run-1");
    const { outcome, abort, calls } = watch(running, { maxRunMs: 50, exemptFromMaxRun: true }, { now: 0 });
    assert.equal(await settledWithin(outcome, 300), "pending");
    assert.equal(calls.interrupt, 0);
    abort.abort();
    await outcome;
  });
});

describe("fix 12: headless children exit when their controller disappears", () => {
  function fakeTimers() {
    let tick: (() => void) | null = null;
    const timers: HeartbeatTimers = {
      setInterval(fn) {
        tick = fn;
        return 1;
      },
      clearInterval() {
        tick = null;
      },
    };
    return { timers, tick: () => tick?.() };
  }

  it("the heartbeat loop calls onParentGone once when the parent check fails", () => {
    const file = join(tempDir(), "s.jsonl.heartbeat");
    let parentAlive = true;
    let gone = 0;
    const t = fakeTimers();
    startHeartbeat(file, "run-1", Date.now, t.timers, HEARTBEAT_MS, {
      parentAlive: () => parentAlive,
      onParentGone: () => void (gone += 1),
    });
    t.tick();
    assert.equal(gone, 0);
    parentAlive = false;
    t.tick();
    t.tick();
    assert.equal(gone, 1);
  });

  it("watchParentProcess tracks a real pid and is not fooled by its disappearance", async () => {
    const parent = spawn("sleep", ["30"], { stdio: "ignore" });
    const alive = watchParentProcess(parent.pid!);
    assert.equal(alive(), true);
    parent.kill("SIGKILL");
    await new Promise((resolve) => parent.once("exit", resolve));
    assert.equal(alive(), false);
    assert.equal(watchParentProcess(2 ** 30)(), false, "an absent pid is gone from the start");
  });
});
