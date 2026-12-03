import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import {
  addProjects, execGit, findRepositories, isScannable, pluginStateDir, projectRoot, readProjects, runningGitGraphs, scanRepositories,
} from './git-graph-projects.ts';

function sandbox(t: test.TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'git-graph-projects-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function gitInit(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return folder;
}

test('the plugin state directory follows XDG_STATE_HOME, defaulting to ~/.local/state', () => {
  assert.equal(pluginStateDir('p.id', {}, '/home/u'), '/home/u/.local/state/herdr/plugins/p.id');
  assert.equal(pluginStateDir('p.id', { XDG_STATE_HOME: '/xdg' }, '/home/u'), '/xdg/herdr/plugins/p.id');
  assert.equal(pluginStateDir('p.id', { XDG_STATE_HOME: ' ' }, '/home/u'), '/home/u/.local/state/herdr/plugins/p.id');
});

test('the home folder and the filesystem root are never scanned', () => {
  assert.equal(isScannable('/home/u', '/home/u'), false);
  assert.equal(isScannable('/home/u/', '/home/u'), false);
  assert.equal(isScannable('/', '/home/u'), false);
  assert.equal(isScannable('/home/u/code', '/home/u'), true);
});

test('finds nested repositories down to the depth limit, skipping hidden, dependency and symlinked folders', async t => {
  const root = sandbox(t);
  gitInit(root); // the scanned folder itself is not listed
  gitInit(join(root, 'api'));
  gitInit(join(root, 'api', 'plugins', 'auth')); // a repository inside a repository
  gitInit(join(root, 'group', 'web'));
  gitInit(join(root, 'a', 'b', 'c', 'too-deep'));
  gitInit(join(root, '.hidden', 'repo'));
  gitInit(join(root, 'node_modules', 'pkg'));
  symlinkSync(join(root, 'group'), join(root, 'link'));
  mkdirSync(join(root, 'docs'));
  assert.deepEqual(await findRepositories(root), [
    join(root, 'api'), join(root, 'api', 'plugins', 'auth'), join(root, 'group', 'web'),
  ]);
});

test('a missing folder scans to nothing', async t => {
  assert.deepEqual(await findRepositories(join(sandbox(t), 'missing')), []);
});

test('a linked worktree resolves to its main worktree root, and a non-repository to nothing', async t => {
  const root = sandbox(t);
  const main = gitInit(join(root, 'main'));
  execFileSync('git', ['worktree', 'add', '-q', join(root, 'feature')], { cwd: main, stdio: 'ignore' });
  assert.equal(await projectRoot(execGit, main), main);
  assert.equal(await projectRoot(execGit, join(root, 'feature')), main);
  mkdirSync(join(root, 'plain'));
  writeFileSync(join(root, 'plain', '.git'), 'not a gitdir pointer');
  assert.equal(await projectRoot(execGit, join(root, 'plain')), undefined);
});

test('adding projects keeps existing entries, skips duplicates and creates the state folder', async t => {
  const file = join(sandbox(t), 'state', 'projects.json');
  assert.deepEqual(await addProjects(file, ['/a', '/b', '/a']), ['/a', '/b']);
  assert.deepEqual(await addProjects(file, ['/b', '/c']), ['/c']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: ['/a', '/b', '/c'] });
});

test('adding nothing new does not write the file', async t => {
  const file = join(sandbox(t), 'projects.json');
  writeFileSync(file, '{"projects":["/a"]}');
  assert.deepEqual(await addProjects(file, ['/a']), []);
  assert.equal(readFileSync(file, 'utf8'), '{"projects":["/a"]}');
});

test('a projects file that is not a projects list is reported and left untouched', async t => {
  const folder = sandbox(t);
  for (const content of ['{not json', '{"projects":"x"}', '{"projects":[1]}']) {
    const file = join(folder, 'projects.json');
    writeFileSync(file, content);
    await assert.rejects(addProjects(file, ['/a']));
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('git failing to run is thrown for reporting, unlike a folder git rejects as a repository', async () => {
  const fatal = Object.assign(new Error('fatal: not a git repository'), { code: 128 });
  assert.equal(await projectRoot(async () => { throw fatal; }, '/x'), undefined);
  const spawn = Object.assign(new Error('spawn git EMFILE'), { code: 'EMFILE' });
  await assert.rejects(projectRoot(async () => { throw spawn; }, '/x'), /EMFILE/);
});

test('scanning resolves each repository to its project root once, and reports folders where git failed', async t => {
  const root = sandbox(t);
  const api = gitInit(join(root, 'api'));
  gitInit(join(root, 'web'));
  gitInit(join(root, 'broken'));
  execFileSync('git', ['worktree', 'add', '-q', join(root, 'api-feature')], { cwd: api, stdio: 'ignore' });
  const git = async (cwd: string, args: string[]) => {
    if (cwd.endsWith('broken')) throw Object.assign(new Error('spawn git EMFILE\nmore'), { code: 'EMFILE' });
    return execGit(cwd, args);
  };
  assert.deepEqual(await scanRepositories(root, git), {
    roots: [api, join(root, 'web')],
    failures: [`${join(root, 'broken')}: spawn git EMFILE`],
  });
});

test('scanning runs at most the given number of git processes at once', async t => {
  const root = sandbox(t);
  for (let index = 0; index < 12; index++) mkdirSync(join(root, `r${index}`, '.git'), { recursive: true });
  let active = 0;
  let peak = 0;
  const git = async (cwd: string) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return `worktree ${cwd}\0`;
  };
  const { roots } = await scanRepositories(root, git, 4);
  assert.equal(roots.length, 12);
  assert.equal(peak, 4);
});

test('scanning never touches the home folder', async () => {
  const { homedir } = await import('node:os');
  let called = false;
  assert.deepEqual(await scanRepositories(homedir(), async () => { called = true; return ''; }), { roots: [], failures: [] });
  assert.equal(called, false);
});

test('reading Projects: a missing file is empty, an invalid one throws', async t => {
  const folder = sandbox(t);
  assert.deepEqual(await readProjects(join(folder, 'missing.json')), []);
  writeFileSync(join(folder, 'bad.json'), '{"projects":[1]}');
  await assert.rejects(readProjects(join(folder, 'bad.json')), /does not hold a projects list/);
});

test('adding projects keeps entries saved since the caller read the file', async t => {
  const file = join(sandbox(t), 'projects.json');
  await addProjects(file, ['/a']);
  writeFileSync(file, '{"projects":["/a","/user-added"]}'); // herdr-git saved a project meanwhile
  await addProjects(file, ['/b']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: ['/a', '/user-added', '/b'] });
});

test('concurrent writers use separate temporary files, so neither rename fails', async t => {
  const file = join(sandbox(t), 'projects.json');
  await Promise.all([addProjects(file, ['/a']), addProjects(file, ['/b'])]);
  assert.ok((await readProjects(file)).length >= 1);
});

test('a failed write leaves no temporary file behind', async t => {
  const folder = sandbox(t);
  const file = join(folder, 'projects.json');
  writeFileSync(file, '{"projects":["/a"]}');
  await assert.rejects(addProjects(file, ['/b'], async () => { throw new Error('rename failed'); }), /rename failed/);
  assert.deepEqual(readdirSync(folder), ['projects.json']);
  assert.equal(readFileSync(file, 'utf8'), '{"projects":["/a"]}');
});

test('running graphs are matched by executable name (Linux comm) or path (macOS comm), never by arguments', async () => {
  const ps = [
    '  101 herdr-git',
    '  102 /Users/u/Library/Application Support/herdr/plugins/x/target/release/herdr-git',
    '  103 nvim',
    '  104 herdr-git-other',
    '  105 /usr/bin/not-herdr-git',
    '',
  ].join('\n');
  assert.deepEqual(await runningGitGraphs(async () => ps), [101, 102]);
});

test('a real herdr-git at a long path is found even when COLUMNS is narrow, and its arguments are not', async t => {
  const folder = join(sandbox(t), 'x'.repeat(120), 'checkout', 'target', 'release');
  mkdirSync(folder, { recursive: true });
  const program = join(folder, 'herdr-git');
  // No exec: the shell keeps running the script, so its process name stays herdr-git.
  writeFileSync(program, '#!/bin/sh\nwhile :; do sleep 0.1; done\n', { mode: 0o755 });
  const graph = spawn(program, [], { stdio: 'ignore' });
  // A long-running program whose argument is a herdr-git path, short enough to survive line truncation.
  const editor = spawn('tail', ['-F', join(sandbox(t), 'herdr-git')], { stdio: 'ignore' });
  t.after(() => { graph.kill(); editor.kill(); });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(editor.exitCode, null, 'the argument holder must still be running');
  const columns = process.env.COLUMNS;
  process.env.COLUMNS = '80';
  try {
    const running = await runningGitGraphs();
    assert.ok(!running.includes(editor.pid!), 'an argument named herdr-git is not a running graph');
    // A shebang script runs as its interpreter on some systems; then only the interpreter is visible.
    if (!running.includes(graph.pid!)) {
      const comm = execFileSync('ps', ['-ww', '-o', 'comm=', '-p', String(graph.pid)], { encoding: 'utf8' }).trim();
      assert.notEqual(basename(comm), 'herdr-git', `herdr-git (${comm}) was not found`);
      t.diagnostic(`this system reports the script as ${comm}; executable matching not exercised`);
    }
  } finally {
    if (columns === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = columns;
  }
});
