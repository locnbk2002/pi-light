/**
 * herdr's managed Pi extension (~/.pi/agent/extensions/herdr-agent-state.ts) marks the pane `blocked`
 * while its `herdr:blocked` counter is above zero, so every `active: true` must be paired with exactly
 * one `active: false`. Outside herdr nobody listens and the events are no-ops.
 */
export const HERDR_BLOCKED_CHANNEL = 'herdr:blocked';
const LABEL_MAX = 120;

type EventBus = { events?: { emit?: (channel: string, data: unknown) => void } } | undefined;

export function herdrLabel(text: string): string {
  const label = text.replace(/\s+/g, ' ').trim();
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

export function emitHerdrBlocked(pi: EventBus, data: { active: boolean; label?: string }): void {
  try { pi?.events?.emit?.(HERDR_BLOCKED_CHANNEL, data); } catch { /* pane status is best-effort */ }
}

/** Marks the herdr pane `blocked` while `fn` waits on the user, and always clears it afterwards. */
export async function withHerdrBlocked<T>(pi: EventBus, label: string, fn: () => Promise<T>): Promise<T> {
  emitHerdrBlocked(pi, { active: true, label: herdrLabel(label) });
  try {
    return await fn();
  } finally {
    emitHerdrBlocked(pi, { active: false });
  }
}
