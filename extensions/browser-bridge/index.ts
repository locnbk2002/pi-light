import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isHerdrSubagentChild, isOneShotInvocation } from '../../lib/run-mode.ts';
import { registerBrowserTools } from './browser-bridge.ts';
import { unattendedOrigins } from './browser-policy.ts';

/**
 * Whether this run gets the browser and which origins skip bound-tab prompts. Interactive and RPC sessions,
 * herdr subagent panes included, get the browser and always ask on the bound tab: a pane has a TUI where the
 * user answers, and it joins the shared relay as its own session. One-shot runs (`-p`, headless subagents
 * included) get no browser, except a one-shot job (not a subagent) that opted in with an unattended-origin
 * allowlist, such as a scheduled report poster. Only that job uses the allowlist.
 */
export function browserRunPolicy(argv = process.argv.slice(2), env = process.env): { register: boolean; unattended: ReadonlySet<string> } {
  const unattended = unattendedOrigins(env);
  const scheduledJob = unattended.size > 0 && isOneShotInvocation(argv) && !isHerdrSubagentChild(env);
  if (isOneShotInvocation(argv) && !scheduledJob) return { register: false, unattended: new Set() };
  return { register: true, unattended: scheduledJob ? unattended : new Set() };
}

/** pi-light browser extension: browser tool and the local bridge to the Chromium add-on. */
export default function piLightBrowserBridge(pi: ExtensionAPI): void {
  const policy = browserRunPolicy();
  if (policy.register) registerBrowserTools(pi, { unattendedOrigins: policy.unattended });
}
