import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  normalizeSummary,
  parseDeniedTools,
  settledErrorReason,
  shouldAutoExitOnAgentEnd,
  shouldMarkUserTookOver,
  writeExitSidecar,
} from "../subagent-done.ts";
import { writeContextUsageSidecar } from "../src/context-usage.ts";
import { watchSubagent } from "../src/watcher.ts";
import {
  clearActiveSubagents,
  markSubagentActive,
  markSubagentInactive,
} from "../src/runtime-state.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  clearActiveSubagents();
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("subagent-done: shouldMarkUserTookOver", () => {
  it("ignores the initial injected task before the first agent run", () => {
    assert.equal(shouldMarkUserTookOver(false), false);
  });

  it("treats later input as manual takeover", () => {
    assert.equal(shouldMarkUserTookOver(true), true);
  });
});

describe("subagent-done: shouldAutoExitOnAgentEnd", () => {
  it("auto-exits after normal completion when there was no takeover", () => {
    const messages = [{ role: "assistant", stopReason: "stop" }];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
  });

  it("auto-exits after normal completion even when the user sent the prompt", () => {
    const messages = [{ role: "assistant", stopReason: "stop" }];
    assert.equal(shouldAutoExitOnAgentEnd(true, messages), true);
  });

  it("stays open after Escape aborts the run", () => {
    const messages = [{ role: "assistant", stopReason: "aborted" }];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
  });

  it("stays open on API errors (timeout, connection failure) so pi can retry", () => {
    const messages = [{ role: "assistant", stopReason: "error", errorMessage: "Request timed out." }];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
  });

  it("stays open on connection errors so pi can retry", () => {
    const messages = [{ role: "assistant", stopReason: "error", errorMessage: "Connection error: WebSocket error" }];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
  });

  it("defaults to exiting when no messages are available", () => {
    assert.equal(shouldAutoExitOnAgentEnd(false, undefined), true);
  });

  it("stays open when the turn produced no new assistant message (errored/retrying turn)", () => {
    // Resumed-session failure mode (verified live, pi 0.80.3): the resume
    // message is delivered, the first request times out, pi schedules a retry,
    // and agent_end fires with the conversation ending at the just-delivered
    // USER message. Walking backwards would find the PREVIOUS conversation's
    // assistant (stopReason "stop") and shut pi down mid-retry.
    const messages = [
      { role: "assistant", stopReason: "stop" }, // stale: pre-resume history
      { role: "user" }, // the resume message — no reply yet
    ];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
  });

  it("still auto-exits when a completed turn follows a resumed conversation", () => {
    const messages = [
      { role: "assistant", stopReason: "stop" },
      { role: "user" },
      { role: "assistant", stopReason: "toolUse" },
      { role: "toolResult" },
      { role: "assistant", stopReason: "stop" },
    ];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
  });

  it("stays open while nested subagents are still running", () => {
    const messages = [{ role: "assistant", stopReason: "stop" }];
    assert.equal(shouldAutoExitOnAgentEnd(false, messages, 2), false);
  });
});

describe("subagent-done: parseDeniedTools", () => {
  it("splits and trims comma-separated names, dropping empties", () => {
    assert.deepEqual(parseDeniedTools(" subagent , subagent_resume ,,bash "), [
      "subagent",
      "subagent_resume",
      "bash",
    ]);
  });

  it("returns an empty list when unset", () => {
    assert.deepEqual(parseDeniedTools(undefined), []);
  });
});

describe("subagent-done: .exit sidecar shapes (cross-extension contract)", () => {
  function makeSessionFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "herdr-done-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "child.jsonl");
  }

  it('done writes exactly {"type":"done"}', () => {
    const sessionFile = makeSessionFile();
    writeExitSidecar(sessionFile, { type: "done" });
    assert.equal(readFileSync(`${sessionFile}.exit`, "utf8"), '{"type":"done"}');
  });

  it("done with a summary carries it after type (older watchers ignore the extra key)", () => {
    const sessionFile = makeSessionFile();
    writeExitSidecar(sessionFile, { type: "done", summary: "  Shipped PR #1.\n" });
    assert.equal(
      readFileSync(`${sessionFile}.exit`, "utf8"),
      '{"type":"done","summary":"Shipped PR #1."}',
    );
  });

  it("done with a blank summary degrades to the exact reference shape", () => {
    const sessionFile = makeSessionFile();
    writeExitSidecar(sessionFile, { type: "done", summary: "   " });
    assert.equal(readFileSync(`${sessionFile}.exit`, "utf8"), '{"type":"done"}');
  });

  it("ping writes type/name/message in reference byte order", () => {
    const sessionFile = makeSessionFile();
    writeExitSidecar(sessionFile, { type: "ping", name: "Worker", message: "need input" });
    assert.equal(
      readFileSync(`${sessionFile}.exit`, "utf8"),
      '{"type":"ping","name":"Worker","message":"need input"}',
    );
  });

  it("publishes context usage atomically with version and subagent id", () => {
    const sessionFile = makeSessionFile();
    assert.equal(
      writeContextUsageSidecar(sessionFile, "child-1", {
        tokens: 75_000,
        contextWindow: 200_000,
        percent: 37.5,
      }),
      true,
    );
    assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.context-usage`, "utf8")), {
      version: 1,
      subagentId: "child-1",
      tokens: 75_000,
      contextWindow: 200_000,
      percent: 37.5,
    });
    assert.deepEqual(
      readdirSync(join(sessionFile, "..")),
      ["child.jsonl.context-usage"],
      "the temporary file is renamed away",
    );
  });
});

describe("subagent-done: module", () => {
  it("loads standalone and exports a default extension factory", async () => {
    const mod = await import("../subagent-done.ts");
    assert.equal(typeof mod.default, "function");
  });
});

describe("subagent-done: normalizeSummary", () => {
  it("trims and drops blank or non-string values", () => {
    assert.equal(normalizeSummary("  report  "), "report");
    assert.equal(normalizeSummary(""), undefined);
    assert.equal(normalizeSummary("\n\t"), undefined);
    assert.equal(normalizeSummary(undefined), undefined);
    assert.equal(normalizeSummary(42), undefined);
  });
});

describe("subagent-done: subagent_done tool writes sidecar and shuts down", () => {
  function makeSessionFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "herdr-done-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "child.jsonl");
  }

  it("does not recreate a consumed sidecar when agent_end follows subagent_done", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origAutoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = origAutoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    const registeredTools: Record<string, any> = {};
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: (tool: any) => { registeredTools[tool.name] = tool; },
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => {},
      getContextUsage: () => undefined,
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);
    await registeredTools.subagent_done.execute("call-1", {}, null, () => {}, fakeCtx);
    assert.equal(existsSync(`${sessionFile}.exit`), true, "tool writes the terminal sidecar");

    rmSync(`${sessionFile}.exit`);
    handlers.agent_end?.(
      { messages: [{ role: "assistant", stopReason: "stop" }] },
      fakeCtx,
    );
    assert.equal(
      existsSync(`${sessionFile}.exit`),
      false,
      "agent_end must not recreate a sidecar already consumed by the watcher",
    );
  });

  it("writes usage before the exact done sidecar and shuts down", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_ID = "child-1";
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origId !== undefined) process.env.PI_SUBAGENT_ID = origId;
      else delete process.env.PI_SUBAGENT_ID;
    });

    const registeredTools: Record<string, any> = {};
    let shutdownCalled = false;
    const fakePi = {
      on: () => {},
      registerTool: (tool: any) => { registeredTools[tool.name] = tool; },
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => {
        assert.ok(existsSync(`${sessionFile}.context-usage`), "usage is published before shutdown");
        assert.ok(existsSync(`${sessionFile}.exit`), "terminal signal is published before shutdown");
        shutdownCalled = true;
      },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 200_000, percent: 37.5 }),
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);

    assert.ok(registeredTools.subagent_done, "subagent_done tool should be registered");
    assert.ok(
      registeredTools.subagent_done.parameters?.properties?.summary,
      "tool schema exposes the summary argument",
    );
    await registeredTools.subagent_done.execute(
      "call-1",
      { summary: "Verdict: HEALTHY. 98/98 writes returned 200." },
      null,
      () => {},
      fakeCtx,
    );

    assert.equal(shutdownCalled, true, "should have called shutdown");
    const sidecar = readFileSync(`${sessionFile}.exit`, "utf8");
    assert.equal(
      sidecar,
      '{"type":"done","summary":"Verdict: HEALTHY. 98/98 writes returned 200."}',
      "should write done sidecar carrying the handoff summary",
    );
    assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.context-usage`, "utf8")), {
      version: 1,
      subagentId: "child-1",
      tokens: 75_000,
      contextWindow: 200_000,
      percent: 37.5,
    });
  });
});

describe("subagent-done: user close without subagent_done leaves no sidecar", () => {
  function makeSessionFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "herdr-done-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "child.jsonl");
  }

  it("no sidecar written when agent_end fires after abort (user Escape)", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origAutoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = origAutoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    let shutdownCalled = false;
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => { shutdownCalled = true; },
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);

    handlers.session_start?.({}, fakeCtx);
    handlers.agent_start?.();
    // User aborts — should NOT auto-exit, no sidecar
    handlers.agent_end?.(
      { messages: [{ role: "assistant", stopReason: "aborted" }] },
      fakeCtx,
    );

    assert.equal(shutdownCalled, false, "should NOT shutdown on abort");
    let sidecarExists = false;
    try { readFileSync(`${sessionFile}.exit`); sidecarExists = true; } catch {}
    assert.equal(sidecarExists, false, "should NOT write sidecar on user abort");
  });
});

describe("subagent-done: session_shutdown context usage fallback", () => {
  function makeSessionFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "herdr-done-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "child.jsonl");
  }

  it("writes once on user shutdown and does not overwrite the first valid snapshot", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_ID = "child-shutdown";
    cleanups.push(() => {
      if (origSession === undefined) delete process.env.PI_SUBAGENT_SESSION;
      else process.env.PI_SUBAGENT_SESSION = origSession;
      if (origId === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = origId;
    });

    const handlers: Record<string, Function> = {};
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    let usage = { tokens: 10, contextWindow: 100, percent: 10 };
    const fakeCtx = {
      getContextUsage: () => usage,
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);
    handlers.session_shutdown?.({}, fakeCtx);
    usage = { tokens: 90, contextWindow: 100, percent: 90 };
    handlers.session_shutdown?.({}, fakeCtx);

    assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.context-usage`, "utf8")), {
      version: 1,
      subagentId: "child-shutdown",
      tokens: 10,
      contextWindow: 100,
      percent: 10,
    });
    assert.equal(existsSync(`${sessionFile}.exit`), false, "fallback does not alter terminal signals");
  });

  it("skips unavailable usage without throwing", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_ID = "child-unknown";
    cleanups.push(() => {
      if (origSession === undefined) delete process.env.PI_SUBAGENT_SESSION;
      else process.env.PI_SUBAGENT_SESSION = origSession;
      if (origId === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = origId;
    });

    const handlers: Record<string, Function> = {};
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);

    assert.doesNotThrow(() => handlers.session_shutdown?.({}, { getContextUsage: () => undefined }));
    assert.equal(existsSync(`${sessionFile}.context-usage`), false);
  });
});

describe("subagent-done: agent_end writes .exit sidecar on clean auto-exit", () => {
  function makeSessionFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "herdr-done-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "child.jsonl");
  }

  it("writes done sidecar when agent_end triggers auto-exit", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origAutoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = origAutoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    let shutdownCalled = false;
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => { shutdownCalled = true; },
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);

    // Simulate session_start to initialize
    handlers.session_start?.({}, fakeCtx);
    // Simulate agent_start so agentStarted = true
    handlers.agent_start?.();
    // Simulate agent_end with a clean completion
    handlers.agent_end?.(
      { messages: [{ role: "assistant", stopReason: "stop" }] },
      fakeCtx,
    );

    assert.equal(shutdownCalled, true, "should have called shutdown");
    const sidecar = readFileSync(`${sessionFile}.exit`, "utf8");
    assert.equal(sidecar, '{"type":"done"}', "should write done sidecar on auto-exit");
  });

  it("does NOT write done sidecar when agent_end is an error (retry)", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origAutoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = origAutoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    let shutdownCalled = false;
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => { shutdownCalled = true; },
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);

    handlers.session_start?.({}, fakeCtx);
    handlers.agent_start?.();
    handlers.agent_end?.(
      { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Request timed out." }] },
      fakeCtx,
    );

    assert.equal(shutdownCalled, false, "should NOT shutdown on error");
    let sidecarExists = false;
    try { readFileSync(`${sessionFile}.exit`); sidecarExists = true; } catch {}
    assert.equal(sidecarExists, false, "should NOT write sidecar on error");
  });

  it("does NOT auto-exit an orchestrator while nested subagents are running", async () => {
    const sessionFile = makeSessionFile();
    const origSession = process.env.PI_SUBAGENT_SESSION;
    const origAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    markSubagentActive("nested-1");
    markSubagentActive("nested-2");
    cleanups.push(() => {
      if (origSession !== undefined) process.env.PI_SUBAGENT_SESSION = origSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (origAutoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = origAutoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    let shutdownCalled = false;
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const fakeCtx = {
      shutdown: () => { shutdownCalled = true; },
      ui: { setWidget: () => {} },
    };

    const mod = await import("../subagent-done.ts");
    mod.default(fakePi as any);
    handlers.agent_end?.(
      { messages: [{ role: "assistant", stopReason: "stop" }] },
      fakeCtx,
    );

    assert.equal(shutdownCalled, false, "should keep the nested orchestrator alive");
    let sidecarExists = false;
    try { readFileSync(`${sessionFile}.exit`); sidecarExists = true; } catch {}
    assert.equal(sidecarExists, false, "must not signal completion before children settle");
  });
});

describe("subagent-done + watcher: only a clean stop is a success (fix 8)", () => {
  it("auto-exit after stopReason length is reported failed with the partial text, not completed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-done-length-"));
    const sessionFile = join(dir, "child.jsonl");
    const partial = { role: "assistant", content: [{ type: "text", text: "partial answer" }], stopReason: "length" };
    writeFileSync(sessionFile, JSON.stringify({ type: "message", id: "a1", message: partial }) + "\n");
    const saved = { session: process.env.PI_SUBAGENT_SESSION, autoExit: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      if (saved.session !== undefined) process.env.PI_SUBAGENT_SESSION = saved.session;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (saved.autoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = saved.autoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });

    const handlers: Record<string, Function> = {};
    let shutdownCalled = false;
    const mod = await import("../subagent-done.ts");
    mod.default({
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    } as any);
    handlers.agent_end({ messages: [partial] }, {
      shutdown: () => { shutdownCalled = true; },
      getContextUsage: () => undefined,
      ui: { setWidget: () => {} },
    });
    assert.equal(shutdownCalled, true, "an auto-exit child still exits instead of hanging");

    const outcome = await watchSubagent(
      {
        id: "run-1", name: "W", task: "t", paneId: "w1:p2", startTime: 0, sessionFile,
        launchScriptFile: join(dir, "x.sh"), interactive: false, autoExit: true,
      },
      {
        client: { paneGet: async () => null, paneRead: async () => "", paneList: async () => [] },
        stream: { watch: () => () => {}, onReconcile: () => () => {} },
        signal: new AbortController().signal,
        pollIntervalMs: 20,
      },
    );
    assert.equal(outcome.kind, "failed");
    assert.equal((outcome as any).reason, "length");
    assert.equal((outcome as any).summary, "partial answer");
  });

  it("auto-exit after a clean stop still writes the done sidecar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-done-stop-"));
    const sessionFile = join(dir, "child.jsonl");
    const saved = { session: process.env.PI_SUBAGENT_SESSION, autoExit: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      if (saved.session !== undefined) process.env.PI_SUBAGENT_SESSION = saved.session;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (saved.autoExit !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = saved.autoExit;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    });
    const handlers: Record<string, Function> = {};
    const mod = await import("../subagent-done.ts");
    mod.default({ on: (e: string, h: Function) => { handlers[e] = h; }, registerTool: () => {}, registerShortcut: () => {}, getAllTools: () => [] } as any);
    handlers.agent_end({ messages: [{ role: "assistant", stopReason: "stop" }] }, { shutdown: () => {}, getContextUsage: () => undefined, ui: { setWidget: () => {} } });
    assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), { type: "done" });
  });
});

describe("subagent-done: settledErrorReason", () => {
  const errored = [{ role: "user" }, { role: "assistant", stopReason: "error", provider: "openai-codex", model: "gpt-6.1-sol", errorMessage: "usage\n limit reached" }];
  it("names the provider, model and error of a run that settled on an error", () => {
    assert.equal(settledErrorReason(errored, false), "provider error on openai-codex/gpt-6.1-sol: usage limit reached");
  });
  it("is undefined for a clean, aborted or orchestrating run", () => {
    assert.equal(settledErrorReason([{ role: "assistant", stopReason: "stop" }], false), undefined);
    assert.equal(settledErrorReason(errored, true), undefined);
    assert.equal(settledErrorReason(errored, false, 1), undefined);
    assert.equal(settledErrorReason(undefined, false), undefined);
  });
});

describe("subagent-done: agent_settled reports a final provider error", () => {
  function setupChild(autoExit: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settled-"));
    const sessionFile = join(dir, "child.jsonl");
    const saved = { s: process.env.PI_SUBAGENT_SESSION, a: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    if (autoExit) process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    cleanups.push(() => {
      if (saved.s !== undefined) process.env.PI_SUBAGENT_SESSION = saved.s;
      else delete process.env.PI_SUBAGENT_SESSION;
      if (saved.a !== undefined) process.env.PI_SUBAGENT_AUTO_EXIT = saved.a;
      else delete process.env.PI_SUBAGENT_AUTO_EXIT;
      rmSync(dir, { recursive: true, force: true });
    });
    const handlers: Record<string, Function> = {};
    const state = { shutdown: 0 };
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const ctx = { shutdown: () => void (state.shutdown += 1), ui: { setWidget: () => {} } };
    return { sessionFile, handlers, state, ctx, fakePi };
  }
  const errorEnd = { messages: [{ role: "assistant", stopReason: "error", provider: "p", model: "m", errorMessage: "usage limit" }] };

  it("writes a failed sidecar and shuts down once the errored run has settled", async () => {
    const c = setupChild(true);
    (await import("../subagent-done.ts")).default(c.fakePi as any);
    c.handlers.session_start?.({}, c.ctx);
    c.handlers.agent_start?.();
    c.handlers.agent_end?.(errorEnd, c.ctx);
    assert.equal(existsSync(`${c.sessionFile}.exit`), false, "agent_end alone may still be followed by a retry");
    c.handlers.agent_settled?.({ type: "agent_settled", aborted: false }, c.ctx);
    assert.equal(c.state.shutdown, 1);
    assert.deepEqual(JSON.parse(readFileSync(`${c.sessionFile}.exit`, "utf8")), { type: "failed", reason: "provider error on p/m: usage limit" });
  });

  it("a retry that recovers is a normal completion, and an aborted run stays open", async () => {
    const c = setupChild(true);
    (await import("../subagent-done.ts")).default(c.fakePi as any);
    c.handlers.session_start?.({}, c.ctx);
    c.handlers.agent_start?.();
    c.handlers.agent_end?.(errorEnd, c.ctx);
    c.handlers.agent_settled?.({ type: "agent_settled", aborted: true }, c.ctx);
    assert.equal(c.state.shutdown, 0);
    assert.equal(existsSync(`${c.sessionFile}.exit`), false);
    c.handlers.agent_start?.();
    c.handlers.agent_end?.({ messages: [{ role: "assistant", stopReason: "stop" }] }, c.ctx);
    c.handlers.agent_settled?.({ type: "agent_settled", aborted: false }, c.ctx);
    assert.equal(c.state.shutdown, 1, "only the clean agent_end exit ran");
    assert.equal(readFileSync(`${c.sessionFile}.exit`, "utf8"), '{"type":"done"}');
  });

  it("interactive (non-auto-exit) children keep an errored session open", async () => {
    const c = setupChild(false);
    (await import("../subagent-done.ts")).default(c.fakePi as any);
    c.handlers.session_start?.({}, c.ctx);
    c.handlers.agent_start?.();
    c.handlers.agent_end?.(errorEnd, c.ctx);
    c.handlers.agent_settled?.({ type: "agent_settled", aborted: false }, c.ctx);
    assert.equal(c.state.shutdown, 0);
    assert.equal(existsSync(`${c.sessionFile}.exit`), false);
  });

  it("the watcher reports the failed sidecar with the provider error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settled-w-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sessionFile = join(dir, "child.jsonl");
    writeFileSync(sessionFile, "");
    writeExitSidecar(sessionFile, { type: "failed", reason: "provider error on p/m: usage limit" });
    const abort = new AbortController();
    const outcome = await watchSubagent(
      { id: "r", name: "w", task: "t", paneId: "p", startTime: 0, sessionFile, launchScriptFile: "x", interactive: false, autoExit: true },
      {
        client: { paneGet: async () => ({ pane_id: "p" }) as any, paneRead: async () => "", paneList: async () => [] },
        stream: { watch: () => () => {}, onReconcile: () => () => {} },
        signal: abort.signal,
        pollIntervalMs: 10,
      },
    );
    abort.abort();
    assert.equal(outcome.kind, "failed");
    assert.equal((outcome as any).reason, "provider error on p/m: usage limit");
  });
});

describe("subagent-done: busy heartbeat follows Pi's run lifecycle", () => {
  it("compaction before agent_start, the run, prompts and nested subagents publish busy at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-busy-"));
    const sessionFile = join(dir, "child.jsonl");
    const saved = { s: process.env.PI_SUBAGENT_SESSION, i: process.env.PI_SUBAGENT_ID, a: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_ID = "run-busy";
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    const handlers: Record<string, Function> = {};
    const fakePi = {
      on: (event: string, handler: Function) => { handlers[event] = handler; },
      registerTool: () => {},
      registerShortcut: () => {},
      getAllTools: () => [],
    };
    const ctx = { shutdown: () => {}, ui: { setWidget: () => {} } };
    cleanups.push(() => {
      handlers.session_shutdown?.({}, ctx);
      for (const [key, value] of [["PI_SUBAGENT_SESSION", saved.s], ["PI_SUBAGENT_ID", saved.i], ["PI_SUBAGENT_AUTO_EXIT", saved.a]] as const) {
        if (value !== undefined) process.env[key] = value;
        else delete process.env[key];
      }
      rmSync(dir, { recursive: true, force: true });
    });
    (await import("../subagent-done.ts")).default(fakePi as any);
    handlers.session_start?.({}, ctx);
    const busy = () => JSON.parse(readFileSync(`${sessionFile}.heartbeat`, "utf8")).busy;
    assert.equal(busy(), false, "a fresh child waiting for its task is idle");

    // Pi 1.10 order for a resumed, near-full child: compaction runs before before_agent_start/agent_start.
    handlers.session_before_compact?.({ type: "session_before_compact" }, ctx);
    assert.equal(busy(), true, "pre-run compaction is work");
    handlers.session_compact?.({ type: "session_compact" }, ctx);
    assert.equal(busy(), false);
    handlers.session_before_compact?.({ type: "session_before_compact" }, ctx);
    handlers.session_compact_failed?.({ type: "session_compact_failed", aborted: true }, ctx);
    assert.equal(busy(), false, "a failed or cancelled compaction ends too");

    handlers.before_agent_start?.({ type: "before_agent_start" }, ctx);
    assert.equal(busy(), true, "the run counts from before_agent_start");
    handlers.agent_start?.();
    handlers.agent_end?.({ messages: [{ role: "assistant", stopReason: "toolUse" }] }, ctx);
    assert.equal(busy(), true, "agent_end is not the end of the run (retries, fallback)");
    handlers.ui_prompt_start?.({ type: "ui_prompt_start" }, ctx);
    handlers.agent_settled?.({ type: "agent_settled", aborted: true }, ctx);
    assert.equal(busy(), true, "an open prompt keeps the child busy");
    handlers.ui_prompt_end?.({ type: "ui_prompt_end" }, ctx);
    assert.equal(busy(), false);

    markSubagentActive("nested-1");
    assert.equal(busy(), true, "a nested subagent is published without waiting for the beat");
    markSubagentInactive("nested-1");
    assert.equal(busy(), false);
  });
});
