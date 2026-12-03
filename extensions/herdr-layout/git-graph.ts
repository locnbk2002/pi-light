import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  addProjects, pluginStateDir, readProjects, runningGitGraphs, scanRepositories, type RepositoryScan,
} from './git-graph-projects.ts';
import { execHerdr, type Herdr } from './herdr-layout.ts';

/**
 * /git-graph: show the JeHwanYoo/herdr-git plugin in its own herdr tab, so the graph never takes
 * space from the orchestrator's tab, where subagent panes split, after adding the git repositories
 * under the current folder to herdr-git's Projects so its Workspaces panel can switch between them.
 *
 * The graph: running the command again focuses the existing graph instead of opening another one.
 * The graph's tab is found by its label, or, when labelling it failed, by the plugin pane this Pi
 * opened (herdr does not report which plugin owns a pane), and the label is retried. The subagent
 * launcher only reuses tabs it opened itself, and herdr naming only renames the calling Pi pane's tab,
 * so neither touches this tab.
 *
 * Projects: herdr-git reads its Projects file only at startup and rewrites the whole file from memory
 * when the user edits Projects, so the file is written only while no herdr-git runs. The graph pane is
 * closed first (only when it is alone in its tab: other panes are the user's), and if another herdr-git
 * still runs, in any workspace, nothing is written and the user is told why. Nothing is written before
 * the old graph is gone, so a failed step leaves the repositories unregistered and the next run finds
 * them again. Whole runs are serialized within one Pi; two Pi processes can still race, which the
 * running-graph check narrows but cannot rule out.
 */
export const GIT_GRAPH_PLUGIN = 'io.github.jehwanyoo.herdr-git';
export const GIT_GRAPH_ENTRYPOINT = 'git';
export const GIT_GRAPH_TAB_LABEL = 'git graph';
/** The label herdr gives a herdr-git plugin pane (its manifest's pane title). */
export const GIT_GRAPH_PANE_LABEL = 'Git';
export const GIT_GRAPH_INSTALL_HINT = 'herdr plugin install JeHwanYoo/herdr-git';
/** How long a closed graph pane's herdr-git process may take to exit. */
const EXIT_WAIT_MS = 3_000;
const EXIT_POLL_MS = 100;

interface TabInfo { tab_id: string; workspace_id?: string; label?: string }
interface PaneInfo { pane_id: string; tab_id?: string; label?: string }

export type GitGraphResult =
  | { action: 'focused' | 'opened'; tabId: string; renameError?: string }
  | { action: 'failed'; error: string; pluginMissing: boolean };

export type Notice = [text: string, level: 'info' | 'warning' | 'error'];

export interface GitGraphProjects {
  scan(folder: string): Promise<RepositoryScan>;
  read(): Promise<string[]>;
  add(roots: readonly string[]): Promise<string[]>;
  /** Process ids of running herdr-git graphs. */
  running(): Promise<number[]>;
}

/** The Projects of the installed herdr-git, in its herdr plugin state directory. */
export function pluginProjects(env: NodeJS.ProcessEnv = process.env): GitGraphProjects {
  const file = join(pluginStateDir(GIT_GRAPH_PLUGIN, env), 'projects.json');
  return {
    scan: folder => scanRepositories(folder),
    read: () => readProjects(file),
    add: roots => addProjects(file, roots),
    running: () => runningGitGraphs(),
  };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const listed = (items: readonly string[], limit = 5) =>
  items.slice(0, limit).join('\n') + (items.length > limit ? `\n… and ${items.length - limit} more` : '');

export class GitGraph {
  /** Plugin panes this Pi opened; finds a graph whose tab could not be labelled. */
  private readonly opened = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly herdr: Herdr,
    private readonly workspaceId: string,
    private readonly projects: GitGraphProjects,
    private readonly exitWaitMs = EXIT_WAIT_MS,
  ) {}

  /** One whole /git-graph run; serialized so concurrent runs neither race on Projects nor open two graphs. */
  run(cwd: string): Promise<{ result: GitGraphResult; notices: Notice[] }> {
    const run = this.queue.then(() => this.runNow(cwd));
    this.queue = run.catch(() => {});
    return run;
  }

  private async runNow(cwd: string): Promise<{ result: GitGraphResult; notices: Notice[] }> {
    const notices: Notice[] = [];
    const pending = await this.unregistered(cwd, notices);
    if (pending.length) await this.register(pending, notices);
    const result = await this.focusOrOpen(cwd);
    if (result.action === 'failed') {
      const hint = result.pluginMissing ? `\nIs the plugin installed? ${GIT_GRAPH_INSTALL_HINT}` : '';
      notices.push([`Could not open the git graph tab: ${result.error}${hint}`, 'error']);
    } else if (result.renameError) {
      notices.push([`The git graph is open, but its tab could not be labelled "${GIT_GRAPH_TAB_LABEL}": ${result.renameError}`, 'warning']);
    }
    return { result, notices };
  }

  /** Project roots under cwd that are not in Projects yet. */
  private async unregistered(cwd: string, notices: Notice[]): Promise<string[]> {
    try {
      const scan = await this.projects.scan(cwd);
      if (scan.failures.length) {
        notices.push([`git could not run in ${plural(scan.failures.length, 'folder', 'folders')}, so they were not added:\n${listed(scan.failures)}`, 'warning']);
      }
      const known = new Set(await this.projects.read());
      return scan.roots.filter(root => !known.has(root));
    } catch (error) {
      notices.push([`Could not add the repositories under ${cwd} to the git graph: ${message(error)}`, 'warning']);
      return [];
    }
  }

  /** Closes this workspace's graph when that is safe, then writes Projects if no herdr-git still runs. */
  private async register(pending: string[], notices: Notice[]): Promise<void> {
    const notAdded = `\nNot added yet:\n${listed(pending)}`;
    try {
      const graph = await this.locate();
      if (graph && (!graph.paneId || graph.others > 0)) {
        notices.push([`New repositories were found, but the "${GIT_GRAPH_TAB_LABEL}" tab also holds other panes, so the graph was not restarted to load them. Close the graph pane, or move the other panes out, and run /git-graph again.${notAdded}`, 'warning']);
        return;
      }
      const own = graph?.paneId ? await this.panePids(graph.paneId) : [];
      const others = (await this.projects.running()).filter(pid => !own.includes(pid));
      if (others.length) {
        notices.push([`New repositories were found, but another git graph is open (process ${others.join(', ')}), and it would overwrite them. Close it and run /git-graph again.${notAdded}`, 'warning']);
        return;
      }
      if (graph?.paneId) {
        await this.herdr(['pane', 'close', graph.paneId]);
        this.opened.delete(graph.paneId);
        if (!await this.exited(own)) {
          notices.push([`The old git graph did not exit, so the new repositories were not added. Run /git-graph again.${notAdded}`, 'warning']);
          return;
        }
      }
      const added = await this.projects.add(pending);
      if (added.length) notices.push([`Added ${plural(added.length, 'repository', 'repositories')} to the git graph's Projects:\n${listed(added)}`, 'info']);
    } catch (error) {
      notices.push([`Could not add the new repositories to the git graph: ${message(error)}${notAdded}`, 'warning']);
    }
  }

  /** This workspace's graph tab: its graph pane (if identifiable) and how many other panes it holds. */
  private async locate(): Promise<{ tabId: string; paneId?: string; others: number } | undefined> {
    const tabId = await this.findTab();
    if (!tabId) return undefined;
    const inTab = (await this.panes()).filter(pane => pane.tab_id === tabId);
    const graph = inTab.find(pane => this.opened.has(pane.pane_id))
      ?? (inTab.length === 1 && inTab[0].label === GIT_GRAPH_PANE_LABEL ? inTab[0] : undefined);
    return { tabId, paneId: graph?.pane_id, others: inTab.length - (graph ? 1 : 0) };
  }

  private async panePids(paneId: string): Promise<number[]> {
    const { process_info: info } = await this.herdr(['pane', 'process-info', '--pane', paneId]) as
      { process_info?: { foreground_processes?: Array<{ pid?: number }> } };
    return (info?.foreground_processes ?? []).flatMap(process => typeof process.pid === 'number' ? [process.pid] : []);
  }

  private async exited(pids: number[]): Promise<boolean> {
    for (let waited = 0; ; waited += EXIT_POLL_MS) {
      const running = await this.projects.running();
      if (!pids.some(pid => running.includes(pid))) return true;
      if (waited >= this.exitWaitMs) return false;
      await sleep(EXIT_POLL_MS);
    }
  }

  private async focusOrOpen(cwd: string): Promise<GitGraphResult> {
    let step = 'list tabs';
    try {
      const tabId = await this.findTab();
      if (tabId) {
        step = 'focus the tab';
        const renameError = await this.label(tabId);
        await this.herdr(['tab', 'focus', tabId]);
        return { action: 'focused', tabId, renameError };
      }
      step = 'open';
      const opened = await this.herdr([
        'plugin', 'pane', 'open', '--plugin', GIT_GRAPH_PLUGIN, '--entrypoint', GIT_GRAPH_ENTRYPOINT,
        '--placement', 'tab', '--workspace', this.workspaceId, '--cwd', cwd, '--focus',
      ]) as { plugin_pane?: { pane?: PaneInfo } };
      const pane = opened.plugin_pane?.pane;
      if (!pane?.pane_id || !pane.tab_id) return { action: 'failed', error: 'herdr did not report the new tab', pluginMissing: false };
      this.opened.add(pane.pane_id);
      return { action: 'opened', tabId: pane.tab_id, renameError: await this.label(pane.tab_id) };
    } catch (error) {
      return { action: 'failed', error: `could not ${step}: ${message(error)}`, pluginMissing: step === 'open' };
    }
  }

  /** The labelled graph tab, else the tab of a still-open plugin pane this Pi opened (closed ones are forgotten). */
  private async findTab(): Promise<string | undefined> {
    const { tabs = [] } = await this.herdr(['tab', 'list', '--workspace', this.workspaceId]) as { tabs?: TabInfo[] };
    const labelled = tabs.find(tab => tab.workspace_id === this.workspaceId && tab.label === GIT_GRAPH_TAB_LABEL);
    if (labelled) return labelled.tab_id;
    if (!this.opened.size) return undefined;
    const alive = new Map((await this.panes()).map(pane => [pane.pane_id, pane.tab_id]));
    for (const id of [...this.opened]) {
      const tabId = alive.get(id);
      if (tabId) return tabId;
      this.opened.delete(id);
    }
    return undefined;
  }

  private async panes(): Promise<PaneInfo[]> {
    const { panes = [] } = await this.herdr(['pane', 'list', '--workspace', this.workspaceId]) as { panes?: PaneInfo[] };
    return panes;
  }

  /** Labels the graph's tab unless it already is; returns the error instead of failing, since the graph itself is open. */
  private async label(tabId: string): Promise<string | undefined> {
    try {
      const { tabs = [] } = await this.herdr(['tab', 'list', '--workspace', this.workspaceId]) as { tabs?: TabInfo[] };
      if (tabs.find(tab => tab.tab_id === tabId)?.label === GIT_GRAPH_TAB_LABEL) return undefined;
      await this.herdr(['tab', 'rename', tabId, GIT_GRAPH_TAB_LABEL]);
      return undefined;
    } catch (error) {
      return message(error);
    }
  }
}

/** Registers /git-graph in a herdr orchestrator pane (not inside a subagent pane). */
export function registerGitGraph(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  herdr: Herdr = execHerdr,
  projects: GitGraphProjects = pluginProjects(env),
): GitGraph | undefined {
  const workspaceId = env.HERDR_WORKSPACE_ID;
  if (!env.HERDR_ENV || !env.HERDR_PANE_ID || !workspaceId || env.PI_SUBAGENT_ID) return undefined;
  const graph = new GitGraph(herdr, workspaceId, projects);
  pi.registerCommand('git-graph', {
    description: 'Open the herdr-git graph in its own herdr tab, after adding the repositories under this folder to its Projects',
    handler: async (_args, ctx) => {
      const { notices } = await graph.run(ctx.cwd);
      for (const [text, level] of notices) ctx.ui.notify(text, level);
    },
  });
  return graph;
}
