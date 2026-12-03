import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isChildRun } from '../../lib/run-mode.ts';
import { registerGitGraph } from './git-graph.ts';
import { registerHerdrLayout } from './herdr-layout.ts';

/**
 * pi-light herdr layout extension: places subagent panes in the orchestrator's herdr tab, and
 * /git-graph keeps the git graph in a tab of its own so it never competes with them.
 */
export default function piLightHerdrLayout(pi: ExtensionAPI): void {
  if (isChildRun()) return;
  registerHerdrLayout(pi);
  registerGitGraph(pi);
}
