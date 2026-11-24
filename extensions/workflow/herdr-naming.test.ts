import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHerdrNaming, tabLabelOwned, tabLockFile, tabOwner, tabStateFile } from './herdr-naming.ts';
import type { PaneInfo, TabInfo } from '../subagents/src/herdr/client.ts';

/** herdr double: tabs in tab-bar order; a tab without a custom label reports its position, like herdr. */
function fakeHerdr(panes: PaneInfo[], tabs: Array<TabInfo & { custom?: string }>) {
  const calls: string[] = [];
  const client = {
    paneGet: async (id: string) => panes.find(pane => pane.pane_id === id) ?? null,
    paneList: async () => panes,
    paneRename: async (id: string, label: string) => { calls.push(`pane ${id} ${label}`); },
    tabList: async () => tabs.map((tab, index) => ({ tab_id: tab.tab_id, number: Number(tab.tab_id.slice(4)), label: tab.custom ?? String(index + 1) })),
    tabRename: async (id: string, label: string) => { calls.push(`tab ${id} ${label}`); tabs.find(tab => tab.tab_id === id)!.custom = label; },
  };
  const label = (id: string) => { const index = tabs.findIndex(tab => tab.tab_id === id); return tabs[index].custom ?? String(index + 1); };
  return { client, calls, label };
}

const pane = (id: string, tab: string, agent?: string): PaneInfo => ({ pane_id: id, tab_id: tab, workspace_id: 'w1', ...(agent ? { agent } : {}) });

test('the earliest Pi pane owns a tab', () => {
  const panes = [pane('w1:p12', 't1', 'pi'), pane('w1:p3', 't1'), pane('w1:p5', 't1', 'pi'), pane('w1:p1', 't2', 'pi')];
  assert.equal(tabOwner(panes, 't1'), 'w1:p5');
  assert.equal(tabOwner([pane('w1:p9', 't3'), pane('w1:p4', 't3')], 't3'), 'w1:p4');
  assert.equal(tabOwner(panes, 'missing'), undefined);
});

test('a tab label is ours while it is the bare position or our last label', () => {
  assert.equal(tabLabelOwned('2', 2, undefined), true);
  assert.equal(tabLabelOwned('2: Old', 2, '2: Old'), true);
  assert.equal(tabLabelOwned('3: Old', 2, '3: Old'), true);
  assert.equal(tabLabelOwned('my tab', 2, '2: Old'), false);
  assert.equal(tabLabelOwned('2: Old', 2, undefined), false);
});

test('the tab owner sets `{position}: {title}`, follows position changes, and a user label locks the tab', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-naming-'));
  const tabs: Array<TabInfo & { custom?: string }> = [{ tab_id: 'w1:t1' }, { tab_id: 'w1:t7' }];
  const { client, calls, label } = fakeHerdr([pane('w1:p1', 'w1:t7', 'pi'), pane('w1:p2', 'w1:t7', 'pi')], tabs);
  const owner = createHerdrNaming({ client, paneId: 'w1:p1', isSubagent: false, stateDir });
  await owner.sync({ name: 'Fix volume', tabTitle: 'Fix volume' });
  assert.deepEqual(calls, ['tab w1:t7 2: Fix volume'], 'the position, not herdr\'s internal number 7');
  assert.equal(readFileSync(tabStateFile(stateDir, 'w1:t7'), 'utf8'), '2: Fix volume');
  // The first tab closed: our stale label is renumbered.
  tabs.shift();
  await owner.sync({ name: 'Fix volume', tabTitle: 'Fix volume' });
  assert.equal(label('w1:t7'), '1: Fix volume');
  // An unnamed session (after /new) shows the bare position.
  await owner.sync({});
  assert.equal(label('w1:t7'), '1');
  // The user renamed the tab in herdr: never touched again.
  tabs[0].custom = 'mine';
  calls.length = 0;
  await owner.sync({ name: 'Other', tabTitle: 'Other' });
  assert.deepEqual(calls, []);
  assert.equal(existsSync(tabLockFile(stateDir, 'w1:t7')), true);
  // The lock holds even when the label returns to the bare position, and for a new instance (Pi reload).
  delete tabs[0].custom;
  const reloaded = createHerdrNaming({ client, paneId: 'w1:p1', isSubagent: false, stateDir });
  await reloaded.sync({ name: 'Other', tabTitle: 'Other' });
  assert.deepEqual(calls, []);
});

test('a cleared or unnamed subagent pane goes back to its launch display name', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-naming-'));
  const { client, calls } = fakeHerdr([pane('w1:p1', 'w1:t1', 'pi'), pane('w1:p7', 'w1:t1', 'pi')], [{ tab_id: 'w1:t1' }]);
  const child = createHerdrNaming({ client, paneId: 'w1:p7', isSubagent: true, defaultPaneLabel: 'Scout', stateDir });
  await child.sync({ name: 'Parent > Child', tabTitle: 'Parent > Child' });
  await child.sync({});
  await child.sync({ name: 'Mine', tabTitle: 'Mine' });
  assert.deepEqual(calls, ['pane w1:p7 Parent > Child', 'pane w1:p7 Scout', 'pane w1:p7 Mine']);
  // A new instance (an unnamed session after /new in that pane) resets a stale label too.
  calls.length = 0;
  await createHerdrNaming({ client, paneId: 'w1:p7', isSubagent: true, defaultPaneLabel: 'Scout', stateDir }).sync({});
  assert.deepEqual(calls, ['pane w1:p7 Scout']);
});

test('a subagent sharing the tab renames only its pane', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-naming-'));
  const { client, calls } = fakeHerdr([pane('w1:p1', 'w1:t1', 'pi'), pane('w1:p7', 'w1:t1', 'pi')], [{ tab_id: 'w1:t1' }]);
  const child = createHerdrNaming({ client, paneId: 'w1:p7', isSubagent: true, stateDir });
  await child.sync({ name: 'Parent > Child', tabTitle: 'Parent > Child' });
  await child.sync({ name: 'Parent > Child', tabTitle: 'Parent > Child' });
  assert.deepEqual(calls, ['pane w1:p7 Parent > Child']);
});

test('a subagent first in an overflow tab owns it; failures never throw', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-naming-'));
  writeFileSync(tabStateFile(stateDir, 'w1:t4'), 'stale');
  const { client, calls } = fakeHerdr([pane('w1:p8', 'w1:t4', 'pi'), pane('w1:p9', 'w1:t4', 'pi')], [{ tab_id: 'w1:t1' }, { tab_id: 'w1:t4' }]);
  const child = createHerdrNaming({ client, paneId: 'w1:p8', isSubagent: true, stateDir });
  await child.sync({ name: 'Parent > Child', tabTitle: 'Par… > Child' });
  assert.deepEqual(calls, ['pane w1:p8 Parent > Child', 'tab w1:t4 2: Par… > Child']);
  const broken = createHerdrNaming({ client: { ...client, paneGet: async () => { throw new Error('down'); } }, paneId: 'w1:p8', isSubagent: false, stateDir });
  await broken.sync({ name: 'x', tabTitle: 'x' });
  assert.equal(createHerdrNaming({ client, paneId: undefined, isSubagent: false, stateDir }).enabled, false);
});
