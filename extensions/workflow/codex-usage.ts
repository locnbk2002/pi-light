/**
 * GPT (ChatGPT subscription, `openai-codex`) usage reserve for the controller.
 *
 * Like the Claude account reserve, a GPT model stops taking new controller turns once either usage
 * window (the 5-hour session or the weekly one) has 20% or less left; the controller list then moves
 * to its next model. Usage is read from the ChatGPT backend's usage endpoint (the one Codex `/status`
 * shows), cached briefly, and checked only at turn boundaries so a running turn keeps its model.
 * The reserve is soft: when no other controller model is usable, GPT still runs.
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { splitModel } from './model-fallback.ts';

export const CODEX_PROVIDER = 'openai-codex';
/** The 80% rule: keep 20% of both GPT windows in reserve. */
export const CODEX_RESERVE = 0.80;
export const CODEX_USAGE_TTL_MS = 60_000;
export const CODEX_USAGE_TIMEOUT_MS = 4_000;
const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';
const JWT_CLAIM = 'https://api.openai.com/auth';

export const isCodexModel = (model: string) => splitModel(model).provider === CODEX_PROVIDER;

export interface CodexWindow {
  /** Used fraction, 0..1. */
  used: number;
  /** Window length in seconds, when reported. */
  windowSeconds?: number;
  /** Epoch ms of the window reset, when reported. */
  resetsAt?: number;
}
export interface CodexUsage {
  /** Primary window: the 5-hour session. */
  session?: CodexWindow;
  /** Secondary window: the week. */
  weekly?: CodexWindow;
  /** The backend says a limit is already reached (or requests are not allowed). */
  limitReached: boolean;
}

function parseWindow(raw: unknown): CodexWindow | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.used_percent !== 'number' || !Number.isFinite(item.used_percent)) return undefined;
  const used = Math.min(Math.max(item.used_percent / 100, 0), 1);
  const windowSeconds = typeof item.limit_window_seconds === 'number' && item.limit_window_seconds > 0 ? item.limit_window_seconds : undefined;
  const resetsAt = typeof item.reset_at === 'number' && item.reset_at > 0 ? item.reset_at * 1000 : undefined;
  return { used, ...(windowSeconds ? { windowSeconds } : {}), ...(resetsAt ? { resetsAt } : {}) };
}

/** Parse the `/wham/usage` reply; undefined when it carries no rate-limit block. */
export function parseCodexUsage(raw: unknown): CodexUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const limit = (raw as Record<string, unknown>).rate_limit;
  if (limit === null || typeof limit !== 'object') return undefined;
  const block = limit as Record<string, unknown>;
  const session = parseWindow(block.primary_window);
  const weekly = parseWindow(block.secondary_window);
  const limitReached = block.limit_reached === true || block.allowed === false;
  if (!session && !weekly && !limitReached) return undefined;
  return { ...(session ? { session } : {}), ...(weekly ? { weekly } : {}), limitReached };
}

const when = (ms: number | undefined) => ms === undefined ? '' : `, resets ${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
const label = (window: CodexWindow, fallback: string) => {
  const seconds = window.windowSeconds;
  if (!seconds) return fallback;
  return seconds % 86_400 === 0 ? `${seconds / 86_400}d` : `${Math.round(seconds / 3600)}h`;
};

/** Why GPT is holding its reserve, or undefined when it may take new turns. A window past its reset no longer counts. */
export function codexReserveReason(usage: CodexUsage | undefined, now: number, reserve = CODEX_RESERVE): string | undefined {
  if (!usage) return undefined;
  const reasons: string[] = [];
  for (const [window, name] of [[usage.session, 'session'], [usage.weekly, 'weekly']] as const) {
    if (!window || window.used < reserve) continue;
    if (window.resetsAt !== undefined && window.resetsAt <= now) continue;
    reasons.push(`${label(window, name)} window ${Math.round(window.used * 100)}% used${when(window.resetsAt)}`);
  }
  if (!reasons.length && usage.limitReached) reasons.push('usage limit reached');
  return reasons.length ? reasons.join('; ') : undefined;
}

/** ChatGPT account id from the Codex access token (a JWT); undefined when absent. */
export function chatgptAccountId(token: string): string | undefined {
  try {
    const part = token.split('.')[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
    const id = (payload[JWT_CLAIM] as Record<string, unknown> | undefined)?.chatgpt_account_id;
    return typeof id === 'string' && id ? id : undefined;
  } catch { return undefined; }
}

type Registry = ExtensionContext['modelRegistry'];
/** Reads the raw usage reply; undefined (or a throw) means unknown. */
export type CodexUsageFetch = (registry: Registry, signal: AbortSignal) => Promise<unknown>;

/** Fetch usage with the Codex login Pi already holds. The token is only sent to the ChatGPT backend. */
export function registryUsageFetch(model: string, fetchImpl: typeof fetch = globalThis.fetch): CodexUsageFetch {
  return async (registry, signal) => {
    const getKey = (registry as Partial<Registry>).getApiKeyForProvider;
    if (typeof getKey !== 'function') return undefined;
    const token = await getKey.call(registry, CODEX_PROVIDER);
    if (!token) return undefined;
    const account = chatgptAccountId(token);
    if (!account) return undefined;
    const { id } = splitModel(model);
    const configured = (registry.find(CODEX_PROVIDER, id) as { baseUrl?: string } | undefined)?.baseUrl?.trim();
    const base = (configured || DEFAULT_BASE_URL).replace(/\/+$/, '').replace(/\/codex(?:\/responses)?$/, '');
    const response = await fetchImpl(`${base}/wham/usage`, {
      headers: { authorization: `Bearer ${token}`, 'chatgpt-account-id': account, originator: 'pi', accept: 'application/json' },
      signal,
    });
    if (!response.ok) return undefined;
    return await response.json();
  };
}

/**
 * Cached GPT usage. One fetch at a time; a failed or unknown read is cached for the same TTL and never
 * holds GPT back (the reserve fails open, like an unmeasured Claude account).
 */
export class CodexUsageMonitor {
  private cached?: { at: number; usage?: CodexUsage };
  private inflight?: Promise<CodexUsage | undefined>;
  /** Reason last reported to the user, so each reserve entry is announced once. */
  private announced?: string;

  constructor(private readonly fetchUsage: CodexUsageFetch, private readonly now: () => number = Date.now,
    private readonly ttlMs = CODEX_USAGE_TTL_MS, private readonly timeoutMs = CODEX_USAGE_TIMEOUT_MS) {}

  private async read(registry: Registry): Promise<CodexUsage | undefined> {
    const now = this.now();
    if (this.cached && now - this.cached.at < this.ttlMs) return this.cached.usage;
    this.inflight ??= (async () => {
      // One deadline for the whole read, login resolution included: a stalled read resolves as unknown
      // and its late result is dropped (only this function writes the cache).
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, this.timeoutMs);
      });
      const fetched = Promise.resolve().then(() => this.fetchUsage(registry, controller.signal))
        .then(raw => parseCodexUsage(raw), () => undefined);
      try {
        const usage = await Promise.race([fetched, deadline]);
        this.cached = { at: this.now(), usage };
        return usage;
      } finally { clearTimeout(timer); }
    })().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  /** Reserve reason for GPT now (refreshing a stale reading), or undefined when GPT may take new turns. */
  async reserved(registry: Registry): Promise<string | undefined> {
    return codexReserveReason(await this.read(registry), this.now());
  }

  /** True the first time a reserve reason is seen since GPT last left its reserve. */
  shouldAnnounce(reason: string | undefined): boolean {
    const announce = !!reason && this.announced === undefined;
    this.announced = reason;
    return announce;
  }
}
