// herdr tab and pane names follow the session name.
//
// The tab belongs to the earliest Pi pane in it: the controller in its own tab, the first subagent in an
// overflow tab. Subagents sharing the controller's tab never rename it; they only rename their own pane.
// The tab label is `{position}: {title}`, where the position is the tab's place in the workspace tab bar
// (herdr's own default label; its `number` field is an internal counter). A label that is neither the
// bare position nor the last label pi-light set was renamed by the user: pi-light writes a lock file for
// that tab and never renames it again, even if the label later returns to the position. The last label and
// the lock are kept in files per tab, because Pi reloads extensions on /new and /resume and a restarted Pi
// must recognise them too.
// Known limitation: herdr has no conditional rename, so a user rename that lands between the tab-list read
// and the rename is overwritten without a lock; the user's next rename is detected and locks the tab.
// Everything is best-effort: failures are ignored and nothing runs outside herdr.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HerdrClient, PaneInfo } from '../subagents/src/herdr/client.ts';
import { readTextFile, writeTextFile } from '../../lib/session-title-file.ts';
import { tabLabelFor } from './session-title.ts';

export interface HerdrNamingOptions {
  client: Pick<HerdrClient, 'paneGet' | 'paneList' | 'paneRename' | 'tabList' | 'tabRename'>;
  /** This process's herdr pane (HERDR_PANE_ID); naming is off without it. */
  paneId: string | undefined;
  /** A subagent child renames its own pane; the controller does not. */
  isSubagent: boolean;
  /** A subagent pane's label while its session is unnamed: the display name it got at launch. */
  defaultPaneLabel?: string;
  /** Directory of the per-tab last-label files. */
  stateDir: string;
}

export interface NameParts {
  /** Session name (`{Parent} > {Child}` for an auto-titled subagent). */
  name?: string;
  /** Title shown in the tab, already within the tab length budget. */
  tabTitle?: string;
}

const paneNumber = (pane: PaneInfo) => {
  const match = /:p(\d+)$/.exec(pane.pane_id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
};

/** Earliest Pi pane of a tab (earliest pane when herdr detected no agent). */
export function tabOwner(panes: readonly PaneInfo[], tabId: string): string | undefined {
  const inTab = panes.filter(pane => pane.tab_id === tabId);
  const pi = inTab.filter(pane => pane.agent === 'pi');
  const candidates = pi.length ? pi : inTab;
  return [...candidates].sort((a, b) => paneNumber(a) - paneNumber(b))[0]?.pane_id;
}

/** Whether pi-light may set a tab's label: still herdr's default (its position), or the last label pi-light set. */
export function tabLabelOwned(label: string | undefined, position: number, lastSet: string | undefined): boolean {
  return label === undefined || label === String(position) || (lastSet !== undefined && label === lastSet);
}

const tabKey = (tabId: string) => tabId.replace(/[^A-Za-z0-9._-]/g, '_');
export function tabStateFile(stateDir: string, tabId: string): string {
  return join(stateDir, `${tabKey(tabId)}.txt`);
}
/** Present once the user renamed the tab: pi-light never touches it again. */
export function tabLockFile(stateDir: string, tabId: string): string {
  return join(stateDir, `${tabKey(tabId)}.locked`);
}

export function createHerdrNaming(options: HerdrNamingOptions) {
  const { client, paneId } = options;
  let queue: Promise<void> = Promise.resolve();
  let lastPaneLabel: string | undefined;

  async function sync(parts: NameParts): Promise<void> {
    if (!paneId) return;
    // An unnamed (or cleared) subagent session shows its launch display name again.
    const paneLabel = parts.name ?? options.defaultPaneLabel;
    if (options.isSubagent && paneLabel && paneLabel !== lastPaneLabel) {
      await client.paneRename(paneId, paneLabel);
      lastPaneLabel = paneLabel;
    }
    const pane = await client.paneGet(paneId);
    const tabId = pane?.tab_id;
    if (!tabId || !pane.workspace_id || tabOwner(await client.paneList(), tabId) !== paneId) return;
    const tabs = await client.tabList(pane.workspace_id);
    const index = tabs.findIndex(tab => tab.tab_id === tabId);
    if (index < 0) return;
    const tab = tabs[index];
    const position = index + 1;
    const lockFile = tabLockFile(options.stateDir, tabId);
    if (existsSync(lockFile)) return;
    const file = tabStateFile(options.stateDir, tabId);
    const lastSet = readTextFile(file);
    if (!tabLabelOwned(tab.label, position, lastSet)) {
      writeTextFile(lockFile, tab.label ?? '');
      return;
    }
    const want = tabLabelFor(position, parts.tabTitle);
    if (tab.label !== want) await client.tabRename(tabId, want);
    if (lastSet !== want) writeTextFile(file, want);
  }

  return {
    enabled: !!paneId,
    /** Queue one sync; syncs run one at a time and never throw. */
    sync(parts: NameParts): Promise<void> {
      queue = queue.then(() => sync(parts)).catch(() => {});
      return queue;
    },
  };
}
