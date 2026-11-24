import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HERDR_BLOCKED_CHANNEL, withHerdrBlocked } from './herdr-blocked.ts';

function bus() {
  const events: Array<{ channel: string; data: { active: boolean; label?: string } }> = [];
  return { events, pi: { events: { emit: (channel: string, data: unknown) => { events.push({ channel, data: data as { active: boolean } }); } } } };
}

test('wraps the dialog in exactly one blocked/unblocked pair', async () => {
  const { events, pi } = bus();
  let seenWhileOpen = 0;
  const result = await withHerdrBlocked(pi, 'Allow   browser\nclick?', async () => { seenWhileOpen = events.length; return true; });
  assert.equal(result, true);
  assert.equal(seenWhileOpen, 1);
  assert.deepEqual(events, [
    { channel: HERDR_BLOCKED_CHANNEL, data: { active: true, label: 'Allow browser click?' } },
    { channel: HERDR_BLOCKED_CHANNEL, data: { active: false } },
  ]);
});

test('clears blocked state when the dialog throws', async () => {
  const { events, pi } = bus();
  await assert.rejects(withHerdrBlocked(pi, 'x', async () => { throw new Error('aborted'); }), /aborted/);
  assert.deepEqual(events.map(e => e.data.active), [true, false]);
});

test('truncates long labels and tolerates a missing or failing event bus', async () => {
  const { events, pi } = bus();
  await withHerdrBlocked(pi, 'y'.repeat(300), async () => undefined);
  assert.ok(events[0].data.label!.length <= 120);
  assert.equal(await withHerdrBlocked(undefined, 'x', async () => 1), 1);
  const broken = { events: { emit: () => { throw new Error('bus down'); } } };
  assert.equal(await withHerdrBlocked(broken, 'x', async () => 2), 2);
});
