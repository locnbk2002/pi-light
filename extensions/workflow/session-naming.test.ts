import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSessionNaming } from './session-naming.ts';
import { DEFAULT_SESSION_TITLE } from './model-fallback.ts';
import { TITLE_ENTRY } from './session-title.ts';
import { titleFilePath } from '../../lib/session-title-file.ts';
import type { JudgeCall } from './effort-judge.ts';
import type { NameParts } from './herdr-naming.ts';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

/** Minimal Pi: handlers, a session name with Pi's asynchronous session_info_changed, and entries. */
function fakePi(options: { entries?: unknown[]; name?: string; sessionId?: string } = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const entries: any[] = [...(options.entries ?? [])];
  /** Set to simulate /tree: the selected branch; otherwise the branch is every entry. */
  let branch: any[] | undefined;
  let name = options.name;
  const emit = async (type: string, event: any = {}) => { for (const handler of handlers.get(type) ?? []) await handler({ type, ...event }, ctx); };
  const ctx = {
    sessionManager: {
      getSessionId: () => options.sessionId ?? 'sess-1',
      getEntries: () => entries,
      getBranch: () => branch ?? entries,
    },
  };
  const pi = {
    on: (type: string, handler: any) => { handlers.set(type, [...(handlers.get(type) ?? []), handler]); },
    getSessionName: () => name,
    setSessionName: (next: string) => { name = next; queueMicrotask(() => void emit('session_info_changed', { name: next })); },
    appendEntry: (customType: string, data: unknown) => { entries.push({ type: 'custom', customType, data }); },
  };
  const user = async (text: string) => {
    const message = { role: 'user', content: [{ type: 'text', text }] };
    entries.push({ type: 'message', message });
    branch?.push({ type: 'message', message });
    await emit('message_end', { message });
    await flush();
  };
  /** The user runs /name. */
  const rename = async (next: string | undefined) => { name = next; await emit('session_info_changed', { name: next }); };
  /** /tree: switch to a branch made of these entries. */
  const navigate = async (selected: any[]) => { branch = selected; await emit('session_tree', { newLeafId: 'x', oldLeafId: 'y' }); };
  return { pi, ctx, entries, emit, user, rename, navigate, name: () => name };
}

function setup(replies: string[], options: Parameters<typeof fakePi>[0] & { parentTitleFile?: string } = {}) {
  const fake = fakePi(options);
  const agentDir = mkdtempSync(join(tmpdir(), 'session-naming-'));
  const prompts: string[] = [];
  const call: JudgeCall = (_model, prompt) => {
    prompts.push(prompt.user);
    return Promise.resolve({ text: replies.shift() ?? '{}', stopReason: 'stop' });
  };
  const synced: NameParts[] = [];
  installSessionNaming(fake.pi as any, {
    settings: { ...DEFAULT_SESSION_TITLE, timeoutMs: 1000 },
    callFor: () => call,
    isAvailable: () => true,
    agentDir,
    parentTitleFile: options.parentTitleFile,
    herdr: { sync: async parts => { synced.push(parts); } },
    herdrRefreshMs: 0,
  });
  return { ...fake, agentDir, prompts, synced };
}

const titleEntries = (entries: any[]) => entries.filter(entry => entry.customType === TITLE_ENTRY).map(entry => entry.data);

test('first title, retitle at turn 3 only when changed, then every 8 turns', async () => {
  const s = setup(['{"title":"Fix waybar volume"}', '{"title":"Fix waybar volume","changed":false}', '{"title":"Herdr tab names","changed":true}']);
  await s.emit('session_start');
  await s.user('fix volume');
  assert.equal(s.name(), 'Fix waybar volume');
  assert.equal(readFileSync(titleFilePath(s.agentDir, 'sess-1'), 'utf8'), 'Fix waybar volume');
  await s.user('two');
  await s.user('three');
  assert.equal(s.prompts.length, 2);
  assert.match(s.prompts[1], /Current title: Fix waybar volume/);
  assert.equal(s.name(), 'Fix waybar volume');
  for (const text of ['4', '5', '6', '7', '8', '9', '10']) await s.user(text);
  assert.equal(s.prompts.length, 2);
  await s.user('now name the herdr tabs');
  assert.equal(s.prompts.length, 3);
  assert.equal(s.name(), 'Herdr tab names');
  // pi-light's own renames never locked the session.
  assert.deepEqual(titleEntries(s.entries).filter(data => data.locked), []);
  assert.deepEqual(s.synced.at(-1), { name: 'Herdr tab names', tabTitle: 'Herdr tab names' });
});

test('every attempt is persisted: a resume after an unchanged or failed attempt keeps the schedule', async () => {
  const s = setup(['{"title":"First"}', '{"title":"First","changed":false}']);
  await s.emit('session_start');
  for (const text of ['1', '2', '3']) await s.user(text);
  assert.equal(s.prompts.length, 2);
  const resumed = setup([], { entries: s.entries, name: 'First' });
  await resumed.emit('session_start');
  await resumed.user('4');
  assert.equal(resumed.prompts.length, 0, 'the turn-3 attempt is remembered, the next one is at turn 11');
  await resumed.emit('session_compact', { compactionEntry: { summary: 's' } });
  await flush();
  assert.equal(resumed.prompts.length, 0, 'compaction keeps its 2-turn gap across the resume');
  // A first title that failed is retried on the schedule, not on every message and not lost on resume.
  const failed = setup(['not json']);
  await failed.emit('session_start');
  await failed.user('1');
  const again = setup(['{"title":"Retried"}'], { entries: failed.entries });
  await again.emit('session_start');
  await again.user('2');
  assert.equal(again.prompts.length, 0);
  await again.user('3');
  assert.equal(again.name(), 'Retried');
});

test('/tree rebuilds the retitle input and schedule from the selected branch and drops a running request', async () => {
  let release!: (text: string) => void;
  const replies = ['{"title":"First"}'];
  const prompts: string[] = [];
  const fake = fakePi();
  installSessionNaming(fake.pi as any, {
    settings: { ...DEFAULT_SESSION_TITLE, timeoutMs: 1000 },
    callFor: () => async (_model, prompt) => {
      prompts.push(prompt.user);
      const next = replies.shift();
      return { text: next ?? await new Promise<string>(resolve => { release = resolve; }), stopReason: 'stop' };
    },
    isAvailable: () => true, agentDir: mkdtempSync(join(tmpdir(), 'session-naming-')),
  });
  await fake.emit('session_start');
  await fake.user('main topic');
  await fake.user('two');
  await fake.user('three'); // turn-3 retitle starts and waits
  assert.equal(prompts.length, 2);
  const msg = (text: string) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
  await fake.navigate([msg('branch start'), msg('b2')]);
  release('{"title":"Stale","changed":true}');
  await flush();
  assert.equal(fake.name(), 'First', 'a request from before /tree is dropped');
  replies.push('{"title":"Branch topic","changed":true}');
  await fake.user('b3');
  assert.equal(prompts.length, 3, 'the branch schedule (turn 3) applies right away');
  assert.match(prompts[2], /First request:\nbranch start/);
  assert.doesNotMatch(prompts[2], /main topic/);
  assert.equal(fake.name(), 'Branch topic');
});

test('clearing a parent name empties its title file, so children drop the prefix', async () => {
  const parent = setup(['{"title":"Session titles"}'], { sessionId: 'parent-1' });
  await parent.emit('session_start');
  await parent.user('one');
  const file = titleFilePath(parent.agentDir, 'parent-1');
  const child = setup(['{"title":"Find naming code"}'], { parentTitleFile: file, sessionId: 'child-1' });
  await child.emit('session_start');
  await child.user('find it');
  assert.equal(child.name(), 'Session titles > Find naming code');
  await parent.rename(undefined);
  assert.equal(readFileSync(file, 'utf8'), '');
  await child.emit('turn_end');
  await flush();
  assert.equal(child.name(), 'Find naming code');
  // A session that never had a title writes no file.
  const unnamed = setup([], { sessionId: 'quiet' });
  await unnamed.emit('session_start');
  assert.equal(existsSync(titleFilePath(unnamed.agentDir, 'quiet')), false);
});

test('a manual rename locks for good, even after the name is cleared and on resume', async () => {
  const s = setup(['{"title":"Auto"}']);
  await s.emit('session_start');
  await s.user('one');
  await s.rename('Mine');
  await s.rename(undefined);
  for (const text of ['2', '3', '4']) await s.user(text);
  assert.equal(s.prompts.length, 1);
  assert.equal(s.name(), undefined);
  // Resume: the persisted lock still holds.
  const resumed = setup([], { entries: s.entries });
  await resumed.emit('session_start');
  for (const text of ['5', '6', '7']) await resumed.user(text);
  assert.equal(resumed.prompts.length, 0);
});

test('a name pi-light did not set (--name, older pi-light) locks on start', async () => {
  const s = setup([], { name: 'Given name' });
  await s.emit('session_start');
  await s.user('one');
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(titleEntries(s.entries), [{ locked: true }]);
  assert.deepEqual(s.synced.at(-1), { name: 'Given name', tabTitle: 'Given name' });
});

test('a title arriving after a manual rename is dropped', async () => {
  let release!: (text: string) => void;
  const reply = new Promise<string>(resolve => { release = resolve; });
  const fake = fakePi();
  installSessionNaming(fake.pi as any, {
    settings: { ...DEFAULT_SESSION_TITLE, timeoutMs: 1000 }, callFor: () => async () => ({ text: await reply, stopReason: 'stop' }),
    isAvailable: () => true, agentDir: mkdtempSync(join(tmpdir(), 'session-naming-')),
  });
  await fake.emit('session_start');
  await fake.user('one');
  await fake.rename('Mine');
  release('{"title":"Auto"}');
  await flush();
  assert.equal(fake.name(), 'Mine');
});

test('compaction retitles with the summary after a 2-turn gap', async () => {
  const s = setup(['{"title":"First"}', '{"title":"First","changed":false}', '{"title":"Compacted topic","changed":true}']);
  await s.emit('session_start');
  await s.user('one');
  await s.user('two');
  await s.user('three');
  assert.equal(s.prompts.length, 2);
  await s.user('four');
  await s.emit('session_compact', { compactionEntry: { summary: 'early' } });
  await flush();
  assert.equal(s.prompts.length, 2, 'one turn since the last attempt is too soon');
  await s.user('five');
  await s.emit('session_compact', { compactionEntry: { summary: 'moved on to tabs' } });
  await flush();
  assert.equal(s.prompts.length, 3);
  assert.match(s.prompts[2], /Summary of the session so far:\nmoved on to tabs/);
  assert.equal(s.name(), 'Compacted topic');
});

test('a subagent is named `{Parent} > {Child}` and follows a parent retitle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parent-title-'));
  const parentFile = join(dir, 'parent.txt');
  writeFileSync(parentFile, 'Session titles');
  const s = setup(['{"title":"Find naming code"}'], { parentTitleFile: parentFile, sessionId: 'child-1' });
  await s.emit('session_start');
  await s.user('You are a scout.\n\nsolutionSpace: investigate only\nFind the naming code.');
  assert.equal(s.name(), 'Session titles > Find naming code');
  // Grandchildren see only this child's own title.
  assert.equal(readFileSync(titleFilePath(s.agentDir, 'child-1'), 'utf8'), 'Find naming code');
  writeFileSync(parentFile, 'Herdr tab names');
  await s.emit('turn_end');
  await flush();
  assert.equal(s.name(), 'Herdr tab names > Find naming code');
  assert.deepEqual(s.synced.at(-1), { name: 'Herdr tab names > Find naming code', tabTitle: 'Herdr tab… > Find naming code' });
  assert.deepEqual(titleEntries(s.entries).filter(data => data.locked), []);
});
