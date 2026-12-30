import {
  isReadAuthorized,
  type SessionTransientTabRequest,
  type TransientTab,
  type TransientTabResolveContext,
  type TransientTabResolveResult,
  type TransientTabRetarget,
} from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Duration, Effect } from 'effect';

import { pluginActivityGroups, subscribeWebPluginRegistry } from '../lib/pluginRegistry';
import { traceStore } from '../lib/uiTrace';

type TransientTabsState = Partial<Record<string, TransientTab[]>>;

/** One stable empty list, so a selector for a session with no tabs never re-renders its reader. */
const NO_TABS: readonly TransientTab[] = [];

/**
 * The tabs plugins opened at runtime, per session. A tab keeps the panel it
 * was opened with: opening the same id again focuses it rather than swapping
 * the component out from under React, unless both opt in to route replacement or the new tab reveals another line. Nothing here survives a reload, which
 * is what makes the tabs temporary.
 */
export const transientTabsStore = traceStore('transientTabs', new Store<TransientTabsState>({}));

export function transientTabsOf(state: TransientTabsState, sessionId: string | null): readonly TransientTab[] {
  return (sessionId === null ? undefined : state[sessionId]) ?? NO_TABS;
}

export function findTransientTab(
  state: TransientTabsState,
  sessionId: string | undefined,
  tabId: string | undefined,
): TransientTab | undefined {
  if (sessionId === undefined || tabId === undefined) return undefined;
  return transientTabsOf(state, sessionId).find((tab) => tab.id === tabId);
}

const sameReveal = (left: TransientTab['reveal'], right: TransientTab['reveal']): boolean =>
  left?.line === right?.line && left?.column === right?.column;

type Factory = () => TransientTab;
const sessionFactories = new Map<string, Map<string, Factory>>();

function replaceTab(sessionId: string, current: TransientTab, tab: TransientTab): void {
  transientTabsStore.setState((state) => ({
    ...state,
    [sessionId]: (state[sessionId] ?? []).map((entry) => (entry === current ? tab : entry)),
  }));
  current.onClose?.(sessionId);
  tab.onOpen?.(sessionId);
}

subscribeWebPluginRegistry(() => {
  for (const [sessionId, factories] of sessionFactories) {
    for (const group of pluginActivityGroups(sessionId)) {
      const factory = group.transientTab;
      const previous = factories.get(group.name);
      if (!factory || previous === factory) continue;
      factories.set(group.name, factory);
      const tabs = transientTabsOf(transientTabsStore.state, sessionId);
      const owned = tabs.find((tab) => tab.activityOwner?.name === group.name);
      if (owned && owned.activityOwner?.factory !== factory) {
        const next = group.restoreTransientTab?.(owned.handoffState?.()) ?? factory();
        if (next.id === owned.id) replaceTab(sessionId, owned, next);
      } else if (!owned && previous && tabs.some((tab) => !tab.activityOwner)) {
        // Legacy groups identify their tab only by the id returned by the factory.
        const next = factory();
        const current = tabs.find((tab) => !tab.activityOwner && tab.id === next.id);
        if (current) replaceTab(sessionId, current, next);
      }
    }
  }
});

export function openTransientTab(sessionId: string, requested: TransientTab): void {
  const owner = requested.activityOwner;
  let tab = requested;
  if (owner || !sessionFactories.has(sessionId)) {
    const groups = pluginActivityGroups(sessionId);
    if (!sessionFactories.has(sessionId)) {
      const factories = new Map<string, Factory>();
      for (const group of groups) if (group.transientTab) factories.set(group.name, group.transientTab);
      sessionFactories.set(sessionId, factories);
    }
    const group = owner && groups.find((entry) => entry.name === owner.name);
    if (group?.transientTab && group.transientTab !== owner?.factory) {
      tab = group.restoreTransientTab?.(requested.handoffState?.()) ?? group.transientTab();
    }
  }
  const current = findTransientTab(transientTabsStore.state, sessionId, tab.id);
  if (current) {
    // A link to another line of an open file brings a panel built for that line; the open one only knows its own.
    if (current !== tab && tab.reveal !== undefined && !sameReveal(current.reveal, tab.reveal)) {
      transientTabsStore.setState((state) => ({
        ...state,
        [sessionId]: (state[sessionId] ?? []).map((entry) => (entry === current ? tab : entry)),
      }));
      return;
    }
    if (!current.replaceOnOpen || !tab.replaceOnOpen || current === tab) return;
    replaceTab(sessionId, current, tab);
    return;
  }
  transientTabsStore.setState((state) => ({ ...state, [sessionId]: [...(state[sessionId] ?? []), tab] }));
  tab.onOpen?.(sessionId);
}

/** A live panel can change its target without replacing the component or firing open/close hooks. */
export function setTransientTabSession(
  sessionId: string,
  tabId: string,
  targetSessionId: string | undefined,
  retainComposer: boolean,
): void {
  retargetTransientTab(sessionId, tabId, { targetSessionId: targetSessionId ?? null, retainComposer });
}

function patchTab(sessionId: string, current: TransientTab, patch: Partial<TransientTab>): void {
  transientTabsStore.setState((state) => ({
    ...state,
    [sessionId]: (state[sessionId] ?? []).map((entry) => (entry === current ? { ...current, ...patch } : entry)),
  }));
}

/** Omitted fields are unchanged; null clears a target or presentation in the same notification. */
export function retargetTransientTab(sessionId: string, tabId: string, patch: TransientTabRetarget): void {
  const tab = findTransientTab(transientTabsStore.state, sessionId, tabId);
  if (!tab) return;
  const targetSessionId =
    patch.targetSessionId === undefined ? tab.targetSessionId : (patch.targetSessionId ?? undefined);
  const presentation = patch.presentation === undefined ? tab.presentation : (patch.presentation ?? undefined);
  const retainComposer = patch.retainComposer ?? tab.retainComposer;
  if (
    tab.targetSessionId === targetSessionId &&
    tab.presentation === presentation &&
    tab.retainComposer === retainComposer
  )
    return;
  patchTab(sessionId, tab, { targetSessionId, retainComposer, presentation });
}

export function updateTransientTabLabel(sessionId: string, tabId: string, label: string): void {
  const tab = findTransientTab(transientTabsStore.state, sessionId, tabId);
  if (!tab || (tab.label === label && !tab.translateLabel)) return;
  patchTab(sessionId, tab, { label, translateLabel: undefined });
}

/** Resolve only; the caller owns focus and aborts on navigation. Never use the module handoff hook here. */
export async function resolveTransientTab(
  request: SessionTransientTabRequest,
  context: TransientTabResolveContext,
): Promise<TransientTabResolveResult> {
  const { sessionId, slotProps, signal } = context;
  const unavailable = (reason: string): TransientTabResolveResult => ({ status: 'unavailable', reason });
  if (signal.aborted) return unavailable('cancelled');
  if (request.version !== 1 || request.descriptor?.v !== 1 || !request.groupId) return unavailable('invalid-request');
  const readStatus = () =>
    slotProps.resolveSessionLiveStatus ? slotProps.resolveSessionLiveStatus(sessionId) : slotProps.ownerLiveStatus;
  const denied = { status: 'denied', reason: 'not-authorized' } as const;
  if (!sessionId || slotProps.sessionId !== sessionId) return denied;
  const initial = readStatus();
  if (!isReadAuthorized(initial)) return denied;
  const generation = initial?.authGeneration;
  const checkAccess = (): TransientTabResolveResult | undefined => {
    const current = readStatus();
    if (!isReadAuthorized(current) || slotProps.sessionId !== sessionId) return denied;
    if (current?.authGeneration !== generation) return { status: 'stale-generation', reason: 'authorization-changed' };
    return undefined;
  };
  const groupForRequest = () => pluginActivityGroups(sessionId).find((group) => group.name === request.groupId);
  const controller = new AbortController();
  return Effect.runPromise(
    Effect.callback<TransientTabResolveResult>((resume) => {
      let started = false;
      let settled = false;
      let resolved = false;
      const cancel = () => finish(unavailable('cancelled'));
      const unsubscribe = subscribeWebPluginRegistry(attempt);
      function finish(result: TransientTabResolveResult) {
        if (settled) return;
        settled = true;
        if (result.status === 'resolved') resolved = true;
        else controller.abort();
        resume(Effect.succeed(result));
      }
      async function attempt() {
        if (started || settled) return;
        try {
          const blocked = checkAccess();
          if (blocked) return finish(blocked);
          const group = groupForRequest();
          if (!group) return;
          if (!group.resolveTransientTab) return finish(unavailable('unsupported'));
          started = true;
          const result = await group.resolveTransientTab(request, { ...context, signal: controller.signal });
          if (settled) return;
          if (!result?.status || (result.status === 'resolved' && !result.tab?.id))
            return finish(unavailable('invalid-result'));
          const stale = groupForRequest()?.resolveTransientTab !== group.resolveTransientTab;
          finish(checkAccess() ?? (stale ? unavailable('provider-changed') : result));
        } catch {
          if (settled) return;
          // Provider errors can contain private tab data. Report a stable reason so the caller can offer a retry.
          finish(unavailable('resolution-failed'));
        }
      }
      signal.addEventListener('abort', cancel, { once: true });
      void attempt();
      return Effect.sync(() => {
        settled = true;
        unsubscribe();
        signal.removeEventListener('abort', cancel);
        if (!resolved) controller.abort();
      });
    }).pipe(
      Effect.timeoutOption(Duration.millis(10_000)),
      Effect.map((found) => (found._tag === 'Some' ? found.value : unavailable('timeout'))),
    ),
  );
}

export function closeTransientTab(sessionId: string, tabId: string): void {
  const tab = findTransientTab(transientTabsStore.state, sessionId, tabId);
  if (tab === undefined) return;
  if (transientTabsStore.state[sessionId]?.length === 1) sessionFactories.delete(sessionId);
  transientTabsStore.setState((state) => ({
    ...state,
    [sessionId]: (state[sessionId] ?? []).filter((candidate) => candidate.id !== tabId),
  }));
  tab.onClose?.(sessionId);
}

/** A session that left takes its tabs with it. */
export function dropTransientTabs(sessionId: string): void {
  const tabs = transientTabsStore.state[sessionId];
  if (tabs === undefined) return;
  sessionFactories.delete(sessionId);
  transientTabsStore.setState((state) => {
    const next = { ...state };
    delete next[sessionId];
    return next;
  });
  for (const tab of tabs) tab.onClose?.(sessionId);
}

export function resetTransientTabs(): void {
  sessionFactories.clear();
  const previous = transientTabsStore.state;
  transientTabsStore.setState(() => ({}));
  for (const [sessionId, tabs] of Object.entries(previous)) {
    for (const tab of tabs ?? []) tab.onClose?.(sessionId);
  }
}

export function useTransientTabs(sessionId: string | null): readonly TransientTab[] {
  return useStore(transientTabsStore, (state) => transientTabsOf(state, sessionId));
}
