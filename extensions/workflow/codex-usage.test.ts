import assert from 'node:assert/strict';
import test from 'node:test';
import { chatgptAccountId, codexReserveReason, CodexUsageMonitor, parseCodexUsage, registryUsageFetch } from './codex-usage.ts';

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const reply = (session: number, weekly: number, extra: Record<string, unknown> = {}) => ({
  rate_limit: { allowed: true, limit_reached: false,
    primary_window: { used_percent: session, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 3600 },
    secondary_window: { used_percent: weekly, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 86_400 }, ...extra },
});
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

test('parseCodexUsage reads both windows and the limit flag', () => {
  const usage = parseCodexUsage(reply(81, 19))!;
  assert.equal(usage.session?.used, 0.81);
  assert.equal(usage.weekly?.used, 0.19);
  assert.equal(usage.session?.resetsAt, NOW + 3600_000);
  assert.equal(usage.limitReached, false);
  assert.equal(parseCodexUsage({}), undefined);
  assert.equal(parseCodexUsage(null), undefined);
  assert.equal(parseCodexUsage({ rate_limit: { limit_reached: true } })?.limitReached, true);
});

test('reserve starts at 80% used on either window and ends at reset', () => {
  assert.equal(codexReserveReason(parseCodexUsage(reply(79, 79)), NOW), undefined);
  assert.match(codexReserveReason(parseCodexUsage(reply(80, 10)), NOW)!, /^5h window 80% used, resets 2026-12-16 13:00Z$/);
  assert.match(codexReserveReason(parseCodexUsage(reply(10, 95)), NOW)!, /^7d window 95% used/);
  assert.equal(codexReserveReason(parseCodexUsage(reply(90, 10)), NOW + 2 * 3600_000), undefined, 'window already reset');
  assert.equal(codexReserveReason(parseCodexUsage(reply(0, 0, { limit_reached: true })), NOW), 'usage limit reached');
  assert.equal(codexReserveReason(undefined, NOW), undefined, 'unknown usage fails open');
});

test('chatgptAccountId reads the auth claim', () => {
  assert.equal(chatgptAccountId(jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } })), 'acct-1');
  assert.equal(chatgptAccountId(jwt({})), undefined);
  assert.equal(chatgptAccountId('not-a-jwt'), undefined);
});

test('registryUsageFetch calls the usage endpoint with the Codex login', async () => {
  const token = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } });
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchStub = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify(reply(5, 5)), { status: 200 });
  }) as unknown as typeof fetch;
  const registry = { getApiKeyForProvider: async (provider: string) => provider === 'openai-codex' ? token : undefined,
    find: () => ({ baseUrl: 'https://chatgpt.com/backend-api/' }) } as never;
  const raw = await registryUsageFetch('openai-codex/gpt-6.1-sol', fetchStub)(registry, new AbortController().signal);
  assert.deepEqual(raw, reply(5, 5));
  assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(calls[0].headers.authorization, `Bearer ${token}`);
  assert.equal(calls[0].headers['chatgpt-account-id'], 'acct-1');
  assert.equal(await registryUsageFetch('openai-codex/x', fetchStub)({ find: () => undefined } as never, new AbortController().signal), undefined,
    'a registry without key access reads nothing');
});

test('monitor caches readings, fails open, and announces each reserve entry once', async () => {
  let now = NOW;
  let calls = 0;
  let next: unknown = reply(85, 10);
  const monitor = new CodexUsageMonitor(async () => { calls++; if (next instanceof Error) throw next; return next; }, () => now, 60_000);
  const registry = {} as never;
  assert.match((await monitor.reserved(registry))!, /85% used/);
  assert.match((await monitor.reserved(registry))!, /85% used/);
  assert.equal(calls, 1, 'cached within the TTL');
  next = new Error('network');
  now += 61_000;
  assert.equal(await monitor.reserved(registry), undefined, 'a failed read never holds GPT back');
  assert.equal(calls, 2);
  assert.equal(monitor.shouldAnnounce('a'), true);
  assert.equal(monitor.shouldAnnounce('a'), false);
  assert.equal(monitor.shouldAnnounce(undefined), false);
  assert.equal(monitor.shouldAnnounce('b'), true);
});

test('monitor: one deadline covers the whole read, login included; waiters share it and a late reply is dropped', async () => {
  let release: (value: unknown) => void = () => {};
  let calls = 0;
  let signal: AbortSignal | undefined;
  const monitor = new CodexUsageMonitor(async (registry, abort) => {
    calls++;
    signal = abort;
    // registryUsageFetch with a login resolver that never settles on its own.
    await registry.getApiKeyForProvider('openai-codex');
    return reply(90, 90);
  }, Date.now, 60_000, 5);
  const registry = { getApiKeyForProvider: () => new Promise(resolve => { release = resolve; }) } as never;
  const results = await Promise.all([monitor.reserved(registry), monitor.reserved(registry)]);
  assert.deepEqual(results, [undefined, undefined], 'a stalled read fails open for every waiter');
  assert.equal(calls, 1, 'concurrent waiters share one read');
  assert.equal(signal?.aborted, true, 'the deadline aborts the request');
  release('token');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await monitor.reserved(registry), undefined, 'the late 90% reply never replaces the cached reading');
  assert.equal(calls, 1);
});

test('registryUsageFetch through the monitor: a login that never resolves cannot hold routing past the deadline', async () => {
  const monitor = new CodexUsageMonitor(registryUsageFetch('openai-codex/gpt-6.1-sol'), Date.now, 60_000, 5);
  const registry = { getApiKeyForProvider: () => new Promise(() => {}), find: () => undefined } as never;
  const started = Date.now();
  assert.equal(await monitor.reserved(registry), undefined);
  assert.ok(Date.now() - started < 1000);
});
