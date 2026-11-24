// Session naming runtime: titles each session with a small model and keeps the title current, names
// subagents `{Parent title} > {Child title}`, and mirrors the name to herdr. The decisions are pure
// functions in session-title.ts and herdr-naming.ts; this module only wires Pi events to them.
//
// Ownership: pi-light records every name it sets in a custom entry. Any other name (/name, --name, an
// older pi-light) locks the session, and the lock is persisted, so auto-titling stays off for good, even
// if the name is cleared later. A title that arrives after a rename or a session switch is dropped.
import { existsSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Cooldowns, type SessionTitleSettings } from './model-fallback.ts';
import type { JudgeCall } from './effort-judge.ts';
import { compactionRetitleAllowed, emptyTitleState, generateTitle, messageText, noteUserMessage, restoreTitleState, retitleDue,
  sessionTitleFor, tabTitleFor, TITLE_ENTRY, type TitleEntryData, type TitleResult, type TitleState } from './session-title.ts';
import { readTextFile, titleFilePath, writeTextFile } from '../../lib/session-title-file.ts';
import type { NameParts } from './herdr-naming.ts';

export interface SessionNamingDeps {
  settings: SessionTitleSettings;
  callFor: (ctx: ExtensionContext) => JudgeCall;
  isAvailable: (ctx: ExtensionContext, model: string) => boolean;
  redact?: (message: unknown) => string;
  /** Profile directory; this session's title file lives under it. */
  agentDir: string;
  /** The launching session's title file (subagent children only). */
  parentTitleFile?: string;
  /** herdr tab/pane naming; absent outside herdr and in one-shot runs. */
  herdr?: { sync(parts: NameParts): Promise<void> };
  /** Seconds between herdr refreshes on turn_end (the tab number can change when tabs close). */
  herdrRefreshMs?: number;
  now?: () => number;
}

const HERDR_REFRESH_MS = 15_000;

export function installSessionNaming(pi: ExtensionAPI, deps: SessionNamingDeps): void {
  const titling = deps.settings.enabled;
  if (!titling && !deps.herdr) return;
  const cooldowns = new Cooldowns();
  const now = deps.now ?? Date.now;
  let state: TitleState = emptyTitleState();
  let sessionId: string | undefined;
  let parent: string | undefined;
  /**
   * Names pi-light set whose session_info_changed has not arrived yet (Pi emits it to extensions
   * asynchronously), so pi-light's own renames are never taken as the user's.
   */
  const pending = new Set<string>();
  let inFlight = false;
  /** Bumped when the session or branch changes; a title request from an older epoch is dropped. */
  let epoch = 0;
  let lastHerdrSync = 0;

  /** Title this session shows its own children and its tab: the title part of an auto name, else the name. */
  const ownTitle = () => {
    const name = pi.getSessionName();
    return name && !state.locked && name === state.autoTitle ? state.base ?? name : name;
  };
  const owned = () => titling && !state.locked && !!state.autoTitle && pi.getSessionName() === state.autoTitle;

  function syncHerdr(): void {
    if (!deps.herdr) return;
    lastHerdrSync = now();
    const name = pi.getSessionName();
    const auto = !!name && !state.locked && name === state.autoTitle && !!state.base;
    const tabTitle = name ? (auto ? tabTitleFor(parent, state.base!) : tabTitleFor(undefined, name)) : undefined;
    void deps.herdr.sync({ name, tabTitle });
  }

  function publish(): void {
    // A session whose name was cleared empties its file, so children drop a stale parent prefix.
    const file = sessionId ? titleFilePath(deps.agentDir, sessionId) : undefined;
    const title = ownTitle();
    if (file && (title || existsSync(file))) writeTextFile(file, title ?? '');
    syncHerdr();
  }

  function apply(base: string, turn: number): void {
    const title = sessionTitleFor(parent, base);
    state.autoTitle = title;
    state.base = base;
    state.lastAttemptTurn = turn;
    pi.appendEntry<TitleEntryData>(TITLE_ENTRY, { title, base, turn });
    if (pi.getSessionName() !== title) {
      pending.add(title);
      pi.setSessionName(title);
    }
    publish();
  }

  function lock(): void {
    if (state.locked) return;
    state.locked = true;
    pi.appendEntry<TitleEntryData>(TITLE_ENTRY, { locked: true });
  }

  /** Read the parent's title; when it changed, recompose an auto-owned name. Returns whether it changed. */
  function refreshParent(): boolean {
    if (!deps.parentTitleFile) return false;
    const next = readTextFile(deps.parentTitleFile);
    if (next === parent) return false;
    parent = next;
    if (owned() && state.base) apply(state.base, state.lastAttemptTurn);
    return true;
  }

  function attempt(ctx: ExtensionContext, retitle: boolean): void {
    if (inFlight) return;
    const before = pi.getSessionName();
    const turn = state.userTurns;
    const owner = ctx.sessionManager.getSessionId();
    const started = epoch;
    state.lastAttemptTurn = turn;
    // Persisted now, so a resume keeps the schedule even when this attempt fails or keeps the title.
    pi.appendEntry<TitleEntryData>(TITLE_ENTRY, { attempt: turn });
    inFlight = true;
    const options = retitle
      ? { retitle: { current: state.base ?? before ?? '', first: state.first ?? '', recent: [...state.recent], summary: state.summary } }
      : { text: state.first ?? '' };
    void generateTitle({ ...options, settings: deps.settings, call: deps.callFor(ctx), cooldowns,
      isAvailable: model => deps.isAvailable(ctx, model), redact: deps.redact })
      .then((result: TitleResult) => {
        // A failure here (session gone, file system) only skips this title.
        if (!result.title || (retitle && !result.changed) || state.locked) return;
        // Dropped when the session switched or the name moved while the model ran.
        if (started !== epoch || (sessionId && owner !== sessionId) || pi.getSessionName() !== before) return;
        if (result.title === state.base) return;
        refreshParent();
        apply(result.title, turn);
      })
      .catch(() => {})
      .finally(() => { if (started === epoch) inFlight = false; });
  }

  /** Rebuild the state from the session (start, resume, fork) or the newly selected branch (/tree). */
  function restore(ctx: ExtensionContext): void {
    epoch += 1;
    inFlight = false;
    const restored = restoreTitleState(ctx.sessionManager.getEntries(), ctx.sessionManager.getBranch(), pi.getSessionName());
    state = restored.state;
    if (restored.lockNow) pi.appendEntry<TitleEntryData>(TITLE_ENTRY, { locked: true });
  }

  /** Naming is best-effort: a failure never reaches Pi or the other handlers of the event. */
  const safe = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A) => { try { handler(...args); } catch {} };

  pi.on('session_start', safe((_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    pending.clear();
    restore(ctx);
    parent = deps.parentTitleFile ? readTextFile(deps.parentTitleFile) : undefined;
    if (owned() && state.base && sessionTitleFor(parent, state.base) !== state.autoTitle) apply(state.base, state.lastAttemptTurn);
    else publish();
  }));

  // /tree moved to another branch: its requests, summary and schedule apply from now on.
  pi.on('session_tree', safe((_event, ctx) => restore(ctx)));

  pi.on('session_info_changed', safe(event => {
    if (event.name !== undefined && pending.delete(event.name)) return;
    // Any name pi-light did not just set is the user's: auto-titling stops for good.
    lock();
    publish();
  }));

  pi.on('message_end', safe((event, ctx) => {
    if (event.message.role !== 'user') return;
    const text = messageText(event.message.content);
    if (!text.trim()) return;
    noteUserMessage(state, text);
    if (!titling || state.locked) return;
    if (!state.autoTitle) {
      // First title for a session nobody named; a failed one is retried on the retitle schedule.
      if (!pi.getSessionName() && (state.lastAttemptTurn === 0 || retitleDue(state.userTurns, state.lastAttemptTurn))) attempt(ctx, false);
    } else if (owned() && retitleDue(state.userTurns, state.lastAttemptTurn)) attempt(ctx, true);
  }));

  pi.on('session_compact', safe((event, ctx) => {
    state.summary = event.compactionEntry.summary;
    if (owned() && compactionRetitleAllowed(state.userTurns, state.lastAttemptTurn)) attempt(ctx, true);
  }));

  pi.on('turn_end', safe(() => {
    const changed = refreshParent();
    if (!changed && deps.herdr && now() - lastHerdrSync >= (deps.herdrRefreshMs ?? HERDR_REFRESH_MS)) syncHerdr();
  }));
}
