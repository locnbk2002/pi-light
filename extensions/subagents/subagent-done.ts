/**
 * Extension loaded into every subagent child pi (via `-e <this file>`).
 * - Shows agent identity + available tools as a styled widget above the editor (toggle with Ctrl+J)
 * - Provides a `subagent_done` tool for autonomous agents to self-terminate
 * - Provides a `caller_ping` tool to ask the parent orchestrator for help
 *
 * Ported from pi-interactive-subagents (MIT, HazAT)
 * pi-extension/subagents/subagent-done.ts @ fix/launch-verify-retry, with the
 * activity recorder stripped (stall detection is discarded in this design —
 * herdr's pane.exited gives truthful lifecycle instead).
 *
 * The `.exit` sidecar written here is a cross-extension contract: the
 * orchestrator's watcher (src/watcher.ts) classifies completion from exactly
 * these shapes — {"type":"done"}, {"type":"done","summary":...},
 * {"type":"failed","reason":...} and {"type":"ping","name":...,"message":...}.
 * Only a clean `stop` is a success; an auto-exit after any other stop reason
 * (e.g. `length`) is signalled as failed so the partial text is not reported
 * as a finished result.
 *
 * The `summary` field is the handoff payload. Reading the child's transcript
 * for "the last assistant text" at sidecar time is racy and lossy: models with
 * extended thinking routinely compose the wrap-up in a thinking block, call
 * `subagent_done` in the same message with no text, and only then emit the
 * final prose — after the watcher has already resolved. Carrying the summary
 * in the sidecar makes the handoff explicit and independent of transcript
 * timing. Watchers that predate the field ignore it and fall back to the
 * transcript, so the two halves may be upgraded independently.
 *
 * Keep this file dependency-light: it loads into EVERY child.
 */
import type { ContextUsage, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { writeFileSync } from "node:fs";

import { writeContextUsageSidecar } from "./src/context-usage.ts";
import { startHeartbeat, watchParentProcess, type Heartbeat, type ParentWatch } from "./src/heartbeat.ts";
import { getActiveSubagentCount, onActiveSubagentsChange } from "./src/runtime-state.ts";

export function shouldMarkUserTookOver(agentStarted: boolean): boolean {
  return agentStarted;
}

export function shouldAutoExitOnAgentEnd(
  _userTookOver: boolean,
  messages: any[] | undefined,
  activeSubagentCount = 0,
): boolean {
  // A subagent can itself act as an orchestrator. Exiting its pi process here
  // would abort the nested watchers, so their eventual results would have no
  // live session to steer. Keep it open until every nested child has settled.
  if (activeSubagentCount > 0) return false;

  // Manual input should not strand an auto-exit subagent. If the latest agent
  // turn completed normally, close the session. Escape/abort still leaves it
  // open for inspection or another prompt.
  if (messages) {
    // A turn that ends at a user message produced no assistant reply — the
    // request errored / is retrying. This happens on resumed sessions whose
    // first request times out (verified live, pi 0.80.3): agent_end fires
    // while pi is "Retrying (1/3)"; walking backwards would find the
    // PREVIOUS conversation's assistant and shut pi down mid-retry.
    const last = messages[messages.length - 1];
    if (last?.role === "user") return false;

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === "assistant") {
        // Don't auto-exit on errors (timeouts, connection failures) — let pi retry.
        // Only exit on clean completions (stop, toolUse) or explicit abort.
        return msg.stopReason !== "aborted" && msg.stopReason !== "error";
      }
    }
  }

  return true;
}

/**
 * Reason to report when a run settled on a provider error, or undefined.
 * Called at `agent_settled`, after Pi's own retries and the controller's
 * settle-time model fallback are done, so the error is final for this run.
 * Without this, an auto-exit child (which never exits on errors) sits idle at
 * its prompt until the parent's limits stop it.
 */
export function settledErrorReason(
  messages: any[] | undefined,
  aborted: boolean,
  activeSubagentCount = 0,
): string | undefined {
  if (aborted || activeSubagentCount > 0 || !messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason !== "error") return undefined;
    const detail = typeof msg.errorMessage === "string" ? msg.errorMessage.replace(/\s+/g, " ").trim() : "";
    const model = typeof msg.provider === "string" && typeof msg.model === "string" ? ` on ${msg.provider}/${msg.model}` : "";
    return `provider error${model}${detail ? `: ${detail}` : ""}`;
  }
  return undefined;
}

/**
 * Headless children get PI_SUBAGENT_PARENT_PID (the controller). When that
 * process disappears (e.g. SIGKILL, which runs no cleanup), the child
 * terminates itself with SIGTERM, pi's own cleanup path for tool processes.
 */
export function parentWatchFromEnv(
  env: Record<string, string | undefined>,
  terminate: () => void = () => process.kill(process.pid, "SIGTERM"),
): ParentWatch | undefined {
  const raw = env.PI_SUBAGENT_PARENT_PID?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return undefined;
  const pid = Number.parseInt(raw, 10);
  if (pid <= 1) return undefined;
  return { parentAlive: watchParentProcess(pid), onParentGone: terminate };
}

export function parseDeniedTools(rawValue: string | undefined): string[] {
  return (rawValue ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export type ExitSidecarData =
  | { type: "done"; summary?: string }
  | { type: "failed"; reason: string }
  | { type: "ping"; name: string; message: string };

/** Stop reason of the latest assistant message, or undefined when there is none. */
export function lastAssistantStopReason(messages: any[] | undefined): string | undefined {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const msg = messages![i];
    if (msg?.role === "assistant") return typeof msg.stopReason === "string" ? msg.stopReason : "unknown stop reason";
  }
  return undefined;
}

/**
 * Normalize a model-supplied summary: trimmed, or undefined when blank so an
 * empty argument degrades to the transcript fallback instead of delivering "".
 */
export function normalizeSummary(summary: unknown): string | undefined {
  if (typeof summary !== "string") return undefined;
  const trimmed = summary.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Write the completion sidecar the orchestrator's watcher classifies from.
 * Byte-shape must match pi-interactive-subagents exactly (key order included)
 * when no summary is carried, so older watchers keep classifying correctly:
 *   {"type":"done"}
 *   {"type":"done","summary":"..."}
 *   {"type":"failed","reason":"..."}
 *   {"type":"ping","name":"...","message":"..."}
 */
export function writeExitSidecar(sessionFile: string, data: ExitSidecarData): void {
  let payload: Record<string, string>;
  if (data.type === "done") {
    payload = { type: "done" };
    const summary = normalizeSummary(data.summary);
    if (summary !== undefined) payload.summary = summary;
  } else if (data.type === "failed") {
    payload = { type: "failed", reason: data.reason };
  } else {
    payload = { type: "ping", name: data.name, message: data.message };
  }
  writeFileSync(`${sessionFile}.exit`, JSON.stringify(payload));
}

export default function (pi: ExtensionAPI) {
  let toolNames: string[] = [];
  let denied: string[] = [];
  let expanded = false;

  // Read subagent identity from env vars (set by parent orchestrator)
  const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
  const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
  const deniedToolsValue = process.env.PI_DENY_TOOLS;
  const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";

  function renderWidget(ctx: { ui: { setWidget: Function } }) {
    ctx.ui.setWidget(
      "subagent-tools",
      (_tui: any, theme: any) => {
        const box = new Box(1, 0, (text: string) => theme.bg("toolSuccessBg", text));

        const label = subagentAgent || subagentName;
        const agentTag = label ? theme.bold(theme.fg("accent", `[${label}]`)) : "";

        if (expanded) {
          // Expanded: full tool list + denied
          const countInfo = theme.fg("dim", ` — ${toolNames.length} available`);
          const hint = theme.fg("muted", "  (Ctrl+J to collapse)");

          const toolList = toolNames
            .map((name: string) => theme.fg("dim", name))
            .join(theme.fg("muted", ", "));

          let deniedLine = "";
          if (denied.length > 0) {
            const deniedList = denied
              .map((name: string) => theme.fg("error", name))
              .join(theme.fg("muted", ", "));
            deniedLine = "\n" + theme.fg("muted", "denied: ") + deniedList;
          }

          const content = new Text(
            `${agentTag}${countInfo}${hint}\n${toolList}${deniedLine}`,
            0,
            0,
          );
          box.addChild(content);
        } else {
          // Collapsed: one-line summary
          const countInfo = theme.fg("dim", ` — ${toolNames.length} tools`);
          const deniedInfo =
            denied.length > 0
              ? theme.fg("dim", " · ") + theme.fg("error", `${denied.length} denied`)
              : "";
          const hint = theme.fg("muted", "  (Ctrl+J to expand)");

          const content = new Text(`${agentTag}${countInfo}${deniedInfo}${hint}`, 0, 0);
          box.addChild(content);
        }

        return box;
      },
      { placement: "aboveEditor" },
    );
  }

  let userTookOver = false;
  let agentStarted = false;
  let contextUsageWritten = false;
  let terminalSidecarWritten = false;

  function signalTerminalSidecar(data: ExitSidecarData): void {
    if (terminalSidecarWritten) return;
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (!sessionFile) return;
    writeExitSidecar(sessionFile, data);
    terminalSidecarWritten = true;
  }

  function snapshotContextUsage(
    ctx: { getContextUsage?: () => ContextUsage | null | undefined },
    fallback = false,
  ): void {
    if (contextUsageWritten) return;

    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    const id = process.env.PI_SUBAGENT_ID;
    if (!sessionFile || !id) return;

    let usage: ContextUsage | null | undefined;
    try {
      usage = ctx.getContextUsage?.();
    } catch {
      return;
    }
    if (usage == null) return;

    try {
      contextUsageWritten = writeContextUsageSidecar(sessionFile, id, usage, {
        overwrite: !fallback,
      });
    } catch {
      // Telemetry is best-effort and must never prevent terminal signaling.
    }
  }

  // Run-scoped heartbeat for the parent's watchdog (pi-light).
  let heartbeat: Heartbeat | null = null;
  // Busy = an agent run (from before_agent_start until agent_settled), a
  // compaction (including the one Pi runs before before_agent_start), a
  // blocking UI prompt or a nested subagent is in progress. The parent stops an
  // auto-exit child that stays idle too long, so a missed end event errs on
  // the busy side (the 2-hour limit still applies).
  let agentRunning = false;
  let compactions = 0;
  let uiPrompts = 0;
  let lastAgentMessages: any[] | undefined;
  const isBusy = () => agentRunning || compactions > 0 || uiPrompts > 0 || getActiveSubagentCount() > 0;
  const unsubscribeActive = onActiveSubagentsChange(() => heartbeat?.syncBusy());

  // Show widget on session start
  pi.on("session_start", (_event, ctx) => {
    const heartbeatSession = process.env.PI_SUBAGENT_SESSION;
    const runId = process.env.PI_SUBAGENT_ID;
    if (heartbeatSession && runId && !heartbeat) {
      heartbeat = startHeartbeat(
        `${heartbeatSession}.heartbeat`,
        runId,
        undefined,
        undefined,
        undefined,
        parentWatchFromEnv(process.env),
        isBusy,
      );
    }

    const tools = pi.getAllTools();
    toolNames = tools.map((t) => t.name).sort();
    denied = parseDeniedTools(deniedToolsValue);

    renderWidget(ctx);
  });

  pi.on("input", () => {
    // Ignore the initial task message that starts an autonomous subagent.
    // Only inputs after the first agent run has started count as user takeover.
    if (!shouldMarkUserTookOver(agentStarted)) return;
    userTookOver = true;
  });

  pi.on("before_agent_start", () => {
    agentRunning = true;
    heartbeat?.touch({ kind: "agent_start" });
  });

  pi.on("agent_start", () => {
    agentStarted = true;
    agentRunning = true;
    heartbeat?.touch({ kind: "agent_start" });
  });

  pi.on("session_before_compact", () => {
    compactions += 1;
    heartbeat?.touch({ kind: "stream" });
  });

  const compactionEnded = () => {
    compactions = Math.max(0, compactions - 1);
    heartbeat?.touch({ kind: "stream" });
  };
  pi.on("session_compact", compactionEnded);
  pi.on("session_compact_failed", compactionEnded);

  pi.on("message_update", () => {
    heartbeat?.touch({ kind: "stream" });
  });

  pi.on("ui_prompt_start", () => {
    uiPrompts += 1;
    heartbeat?.touch({ kind: "stream" });
  });

  pi.on("ui_prompt_end", () => {
    uiPrompts = Math.max(0, uiPrompts - 1);
    heartbeat?.touch({ kind: "stream" });
  });

  pi.on("agent_settled", (event, ctx) => {
    agentRunning = false;
    heartbeat?.touch({ kind: "agent_end" });
    if (!autoExit || terminalSidecarWritten) return;
    const reason = settledErrorReason(lastAgentMessages, event.aborted, getActiveSubagentCount());
    if (!reason) return;
    // Final provider error: report it to the parent now instead of idling at the prompt.
    snapshotContextUsage(ctx);
    signalTerminalSidecar({ type: "failed", reason });
    ctx.shutdown();
  });

  pi.on("turn_start", () => {
    heartbeat?.touch({ kind: "turn_start" });
  });

  pi.on("tool_execution_start", (event) => {
    heartbeat?.touch({ kind: "tool_start", tool: String((event as { toolName?: unknown }).toolName ?? "") });
  });

  pi.on("tool_execution_end", () => {
    heartbeat?.touch({ kind: "tool_end" });
  });

  pi.on("agent_end", (event, ctx) => {
    heartbeat?.touch({ kind: "agent_end" });
    const messages = (event as any).messages as any[] | undefined;
    lastAgentMessages = messages;
    const shouldExit =
      autoExit &&
      shouldAutoExitOnAgentEnd(userTookOver, messages, getActiveSubagentCount());

    if (shouldExit) {
      // Write the .exit sidecar so the watcher classifies this as a proper
      // completion, not a user close. Most models finish and stop talking
      // without explicitly calling subagent_done — a clean auto-exit IS a
      // completion. Any other stop reason (e.g. `length`) is a failure.
      snapshotContextUsage(ctx);
      const stopReason = lastAssistantStopReason(messages);
      signalTerminalSidecar(
        stopReason === undefined || stopReason === "stop"
          ? { type: "done" }
          : { type: "failed", reason: stopReason },
      );
      ctx.shutdown();
      return;
    }

    if (autoExit) {
      // Reset any recorded manual input marker. Auto-exit is decided by whether
      // the latest agent turn completed normally, not by who initiated it.
      userTookOver = false;
    }
  });

  // User-driven exits do not pass through a terminal tool or clean agent_end.
  // Do not overwrite a snapshot already published by another terminal path.
  pi.on("session_shutdown", (_event, ctx) => {
    unsubscribeActive();
    heartbeat?.stop();
    heartbeat = null;
    snapshotContextUsage(ctx, true);
  });

  // Toggle expand/collapse with Ctrl+J
  pi.registerShortcut("ctrl+alt+j", {
    description: "Toggle subagent tools widget",
    handler: (ctx) => {
      expanded = !expanded;
      renderWidget(ctx);
    },
  });

  pi.registerTool({
    name: "caller_ping",
    label: "Caller Ping",
    description:
      "Send a help request to the parent agent and exit this session. " +
      "The parent will be notified with your message and can resume this session with a response. " +
      "Use when you're stuck, need clarification, or need the parent to take action.",
    parameters: Type.Object({
      message: Type.String({ description: "What you need help with" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (!sessionFile) {
        throw new Error(
          "caller_ping is only available in subagent contexts. " +
            "PI_SUBAGENT_SESSION environment variable is not set.",
        );
      }

      snapshotContextUsage(ctx);
      signalTerminalSidecar({
        type: "ping",
        name: process.env.PI_SUBAGENT_NAME ?? "subagent",
        message: params.message,
      });

      ctx.shutdown();
      return {
        content: [
          { type: "text", text: "Ping sent. Session will exit and parent will be notified." },
        ],
        details: {},
        // ctx.shutdown() is a no-op in print mode; terminate stops the agent loop.
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "subagent_done",
    label: "Subagent Done",
    description:
      "Call this tool when you have completed your task. " +
      "It closes this session and delivers `summary` to the caller as your result. " +
      "The caller does NOT see your conversation, thinking, or files you wrote — " +
      "`summary` is the entire handoff, so put the full report in it " +
      "(verdict, what you did, key findings, paths to any artifacts). " +
      "Do not announce the report in a separate message; pass it here.",
    parameters: Type.Object({
      summary: Type.String({
        description:
          "Your complete final report for the caller, in markdown. " +
          "This is the only thing the caller receives.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (sessionFile) {
        snapshotContextUsage(ctx);
        signalTerminalSidecar({ type: "done", summary: normalizeSummary(params?.summary) });
      }
      ctx.shutdown();
      return {
        content: [{ type: "text", text: "Shutting down subagent session." }],
        details: {},
        terminate: true,
      };
    },
  });
}
