import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GIT_GRAPH_INSTALL_HINT, GIT_GRAPH_PANE_LABEL, GIT_GRAPH_TAB_LABEL, GitGraph, registerGitGraph, type GitGraphProjects,
} from './git-graph.ts';

interface FakeTab { tab_id: string; workspace_id: string; label: string }
interface FakePane { pane_id: string; tab_id: string; label?: string; pid: number }

/**
 * Stateful herdr fake: tabs and panes persist across calls, closing a tab's last pane closes the tab,
 * and a closed pane's process stops running. `fail` makes a subcommand (`tab rename`, `plugin pane`, …) throw.
 */
function fakeHerdr(options: { tabs?: FakeTab[]; panes?: FakePane[]; fail?: Set<string>; strayPids?: number[] } = {}) {
  const tabs = [...(options.tabs ?? [])];
  const panes = [...(options.panes ?? [])];
  const fail = options.fail ?? new Set<string>();
  const stray = [...(options.strayPids ?? [])];
  const calls: string[][] = [];
  let next = 9;
  const herdr = async (args: string[]) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    await new Promise(resolve => setImmediate(resolve)); // let concurrent runs interleave
    if (fail.has(command)) throw new Error(`${command} failed`);
    switch (command) {
      case 'tab list': return { tabs: tabs.map(tab => ({ ...tab })) };
      case 'pane list': return { panes: panes.map(({ pid: _pid, ...pane }) => pane) };
      case 'tab rename': tabs.find(tab => tab.tab_id === args[2])!.label = args[3]; return {};
      case 'pane process-info': {
        const pane = panes.find(candidate => candidate.pane_id === args[3])!;
        return { process_info: { foreground_processes: [{ pid: pane.pid }] } };
      }
      case 'pane close': {
        const index = panes.findIndex(pane => pane.pane_id === args[2]);
        const [closed] = panes.splice(index, 1);
        if (!panes.some(pane => pane.tab_id === closed.tab_id)) tabs.splice(tabs.findIndex(tab => tab.tab_id === closed.tab_id), 1);
        return {};
      }
      case 'plugin pane': {
        const pane = { pane_id: `w1:p${next}`, tab_id: `w1:t${next}`, label: GIT_GRAPH_PANE_LABEL, pid: 1000 + next };
        next++;
        tabs.push({ tab_id: pane.tab_id, workspace_id: 'w1', label: String(tabs.length + 1) });
        panes.push(pane);
        const { pid: _pid, ...reported } = pane;
        return { plugin_pane: { pane: reported } };
      }
      default: return {};
    }
  };
  const running = async () => [...panes.filter(pane => pane.label === GIT_GRAPH_PANE_LABEL).map(pane => pane.pid), ...stray];
  return { herdr, calls, tabs, panes, fail, stray, running };
}

/** In-memory Projects; `scan` returns `found`. */
function fakeProjects(fake: ReturnType<typeof fakeHerdr>, found: string[] = [], options: { failures?: string[]; known?: string[] } = {}) {
  const stored = [...(options.known ?? [])];
  const projects: GitGraphProjects & { stored: string[] } = {
    stored,
    scan: async () => ({ roots: [...found], failures: options.failures ?? [] }),
    read: async () => [...stored],
    add: async roots => {
      await new Promise(resolve => setImmediate(resolve));
      const added = roots.filter(root => !stored.includes(root));
      stored.push(...added);
      return added;
    },
    running: fake.running,
  };
  return projects;
}

const graphTab = (id = 'w1:t4'): FakeTab => ({ tab_id: id, workspace_id: 'w1', label: GIT_GRAPH_TAB_LABEL });
const graphPane = (id = 'w1:p4', tab = 'w1:t4', pid = 44): FakePane => ({ pane_id: id, tab_id: tab, label: GIT_GRAPH_PANE_LABEL, pid });
const opens = (calls: string[][]) => calls.filter(call => call[0] === 'plugin').length;
const closes = (calls: string[][]) => calls.filter(call => call[1] === 'close');
const graph = (fake: ReturnType<typeof fakeHerdr>, projects = fakeProjects(fake)) => new GitGraph(fake.herdr, 'w1', projects, 0);

test('opens the plugin pane in a new tab rooted at cwd and labels the tab', async () => {
  const fake = fakeHerdr({ tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: '1: work' }] });
  const { result, notices } = await graph(fake).run('/repo');
  assert.deepEqual(result, { action: 'opened', tabId: 'w1:t9', renameError: undefined });
  assert.deepEqual(notices, []);
  assert.deepEqual(fake.calls.find(call => call[0] === 'plugin'), ['plugin', 'pane', 'open', '--plugin', 'io.github.jehwanyoo.herdr-git',
    '--entrypoint', 'git', '--placement', 'tab', '--workspace', 'w1', '--cwd', '/repo', '--focus']);
  assert.equal(fake.tabs.find(tab => tab.tab_id === 'w1:t9')?.label, GIT_GRAPH_TAB_LABEL);
});

test('focuses the existing git graph tab of this workspace instead of opening another', async () => {
  const fake = fakeHerdr({ tabs: [{ ...graphTab('w2:t3'), workspace_id: 'w2' }, graphTab()], panes: [graphPane()] });
  assert.deepEqual((await graph(fake).run('/repo')).result, { action: 'focused', tabId: 'w1:t4', renameError: undefined });
  assert.deepEqual(fake.calls.at(-1), ['tab', 'focus', 'w1:t4']);
  assert.equal(opens(fake.calls), 0);
});

test('a failed tab rename is reported, and the next run finds the unlabelled graph and retries the label', async () => {
  const fake = fakeHerdr({ fail: new Set(['tab rename']) });
  const git = graph(fake);
  const first = await git.run('/repo');
  assert.deepEqual(first.result, { action: 'opened', tabId: 'w1:t9', renameError: 'tab rename failed' });
  assert.equal(first.notices[0][1], 'warning');
  assert.ok(first.notices[0][0].startsWith('The git graph is open'));
  fake.fail.clear();
  assert.deepEqual((await git.run('/repo')).result, { action: 'focused', tabId: 'w1:t9', renameError: undefined });
  assert.equal(opens(fake.calls), 1);
  assert.equal(fake.tabs.find(tab => tab.tab_id === 'w1:t9')?.label, GIT_GRAPH_TAB_LABEL);
});

test('a graph pane the user closed is forgotten and a new graph opens', async () => {
  const fake = fakeHerdr({ fail: new Set(['tab rename']) });
  const git = graph(fake);
  await git.run('/repo');
  fake.panes.length = 0;
  fake.tabs.length = 0;
  assert.equal((await git.run('/repo')).result.action, 'opened');
  assert.equal(opens(fake.calls), 2);
});

test('concurrent runs open one graph and register each repository once', async () => {
  const fake = fakeHerdr();
  const projects = fakeProjects(fake, ['/code/a', '/code/b']);
  const git = graph(fake, projects);
  const runs = await Promise.all([git.run('/code'), git.run('/code')]);
  assert.deepEqual(runs.map(run => run.result.action), ['opened', 'focused']);
  assert.equal(opens(fake.calls), 1);
  assert.deepEqual(projects.stored, ['/code/a', '/code/b']);
  assert.deepEqual(runs.map(run => run.notices.length), [1, 0]);
});

test('a failed run does not block the next one', async () => {
  const fake = fakeHerdr({ fail: new Set(['tab list']) });
  const git = graph(fake);
  const { result, notices } = await git.run('/repo');
  assert.deepEqual(result, { action: 'failed', error: 'could not list tabs: tab list failed', pluginMissing: false });
  assert.ok(!notices[0][0].includes(GIT_GRAPH_INSTALL_HINT));
  fake.fail.clear();
  assert.equal((await git.run('/repo')).result.action, 'opened');
});

test('only a failure to open the plugin pane suggests installing the plugin', async () => {
  const fake = fakeHerdr({ fail: new Set(['plugin pane']) });
  const { result, notices } = await graph(fake).run('/repo');
  assert.deepEqual(result, { action: 'failed', error: 'could not open: plugin pane failed', pluginMissing: true });
  assert.deepEqual(notices.map(notice => notice[1]), ['error']);
  assert.ok(notices[0][0].includes(GIT_GRAPH_INSTALL_HINT));
});

test('new repositories close the lone graph pane, are written once its process exits, then a fresh graph opens', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane()] });
  const projects = fakeProjects(fake, ['/code/a', '/code/b'], { known: ['/code/a'] });
  const { result, notices } = await graph(fake, projects).run('/code');
  assert.equal(result.action, 'opened');
  assert.deepEqual(closes(fake.calls), [['pane', 'close', 'w1:p4']]);
  assert.deepEqual(projects.stored, ['/code/a', '/code/b']);
  assert.deepEqual(notices, [["Added 1 repository to the git graph's Projects:\n/code/b", 'info']]);
  assert.equal(fake.tabs.filter(tab => tab.label === GIT_GRAPH_TAB_LABEL).length, 1);
});

test('no new repositories leaves the open graph running and just focuses it', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane()] });
  const projects = fakeProjects(fake, ['/code/a'], { known: ['/code/a'] });
  assert.deepEqual((await graph(fake, projects).run('/code')).notices, []);
  assert.deepEqual(closes(fake.calls), []);
  assert.deepEqual(fake.calls.at(-1), ['tab', 'focus', 'w1:t4']);
});

test('a graph tab the user split is never closed: nothing is written and the user is told why', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane(), { pane_id: 'w1:p5', tab_id: 'w1:t4', pid: 55 }] });
  const projects = fakeProjects(fake, ['/code/a']);
  const { result, notices } = await graph(fake, projects).run('/code');
  assert.deepEqual(closes(fake.calls), []);
  assert.deepEqual(projects.stored, []);
  assert.equal(result.action, 'focused');
  assert.equal(notices[0][1], 'warning');
  assert.match(notices[0][0], /also holds other panes[\s\S]*Not added yet:\n\/code\/a/);
});

test('a labelled tab without an identifiable graph pane is never closed', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [{ pane_id: 'w1:p5', tab_id: 'w1:t4', label: 'shell', pid: 55 }] });
  const projects = fakeProjects(fake, ['/code/a']);
  await graph(fake, projects).run('/code');
  assert.deepEqual(closes(fake.calls), []);
  assert.deepEqual(projects.stored, []);
});

test('another running herdr-git blocks the write, and this graph is left running', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane()], strayPids: [77] });
  const projects = fakeProjects(fake, ['/code/a']);
  const { notices } = await graph(fake, projects).run('/code');
  assert.deepEqual(closes(fake.calls), []);
  assert.deepEqual(projects.stored, []);
  assert.match(notices[0][0], /another git graph is open \(process 77\)/);
  fake.stray.length = 0; // the user closed the other graph: the next run registers
  await graph(fake, projects).run('/code');
  assert.deepEqual(projects.stored, ['/code/a']);
});

test('a failed close writes nothing, so the next run finds the repositories again and restarts the graph', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane()], fail: new Set(['pane close']) });
  const projects = fakeProjects(fake, ['/code/a']);
  const git = graph(fake, projects);
  const first = await git.run('/code');
  assert.deepEqual(projects.stored, []);
  assert.match(first.notices[0][0], /Could not add the new repositories[\s\S]*pane close failed[\s\S]*Not added yet/);
  fake.fail.clear();
  const second = await git.run('/code');
  assert.deepEqual(projects.stored, ['/code/a']);
  assert.equal(second.result.action, 'opened');
});

test('a graph process that does not exit after its pane closed blocks the write', async () => {
  const fake = fakeHerdr({ tabs: [graphTab()], panes: [graphPane()] });
  const projects = fakeProjects(fake, ['/code/a']);
  projects.running = async () => [44]; // the closed pane's process keeps running
  const { notices } = await graph(fake, projects).run('/code');
  assert.deepEqual(projects.stored, []);
  assert.match(notices[0][0], /did not exit/);
});

test('scan failures and an unreadable Projects file are warnings, and the graph still opens', async () => {
  const fake = fakeHerdr();
  const projects = fakeProjects(fake, ['/code/a'], { failures: ['/code/b: spawn git EMFILE'] });
  let { result, notices } = await graph(fake, projects).run('/code');
  assert.equal(result.action, 'opened');
  assert.deepEqual(notices.map(notice => notice[1]), ['warning', 'info']);
  assert.match(notices[0][0], /git could not run in 1 folder[\s\S]*EMFILE/);
  const broken = fakeHerdr();
  const unreadable = fakeProjects(broken, ['/code/a']);
  unreadable.read = async () => { throw new Error('bad projects.json'); };
  ({ result, notices } = await graph(broken, unreadable).run('/code'));
  assert.equal(result.action, 'opened');
  assert.match(notices[0][0], /bad projects\.json/);
});

test('long repository lists are shortened in notices', async () => {
  const fake = fakeHerdr();
  const roots = Array.from({ length: 8 }, (_, index) => `/code/r${index}`);
  const { notices } = await graph(fake, fakeProjects(fake, roots)).run('/code');
  assert.match(notices[0][0], /^Added 8 repositories[\s\S]*\/code\/r4\n… and 3 more$/);
});

test('registers /git-graph only in a herdr orchestrator pane, and the command shows every notice', async () => {
  const names: string[] = [];
  let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const pi = { registerCommand: (name: string, spec: { handler: typeof handler }) => { names.push(name); handler = spec.handler; } } as any;
  const fake = fakeHerdr({ fail: new Set(['plugin pane']) });
  const projects = fakeProjects(fake);
  assert.equal(registerGitGraph(pi, {}, fake.herdr, projects), undefined);
  assert.equal(registerGitGraph(pi, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', PI_SUBAGENT_ID: 'x' }, fake.herdr, projects), undefined);
  assert.equal(registerGitGraph(pi, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' }, fake.herdr, projects), undefined);
  assert.deepEqual(names, []);
  assert.ok(registerGitGraph(pi, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1' }, fake.herdr, projects));
  assert.deepEqual(names, ['git-graph']);
  const notes: string[][] = [];
  await handler!('', { cwd: '/repo', ui: { notify: (text: string, level: string) => notes.push([text, level]) } });
  assert.equal(notes.length, 1);
  assert.equal(notes[0][1], 'error');
});
