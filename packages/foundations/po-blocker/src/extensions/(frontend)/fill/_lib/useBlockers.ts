import { useEffect, useMemo, useSyncExternalStore } from 'react';

import type {
  BlockerCard as HomeBlocker,
  BlockerViewState as State,
  BlockerReply,
  BlockerRequestProps,
} from '../../../../types/homeBlocker';
type Snapshot = NonNullable<State['snapshot']>;
type Action = 'details' | 'resolve' | 'retryNow';
type Invoke = (call: {
  mount: { scope: 'host' };
  service: string;
  method: string;
  input: Record<string, unknown>;
}) => Promise<unknown>;
const unavailable: Snapshot = { coverage: 'unavailable', items: [] };
function time(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}
export function decision(item: HomeBlocker) {
  return item.category === 'decision' && item.canResolve;
}
export function presentation(item: HomeBlocker) {
  const status = decision(item)
    ? 'Needs you'
    : item.state === 'recovering'
      ? 'Recovering'
      : item.state === 'escalated'
        ? 'Escalated'
        : 'Blocked';
  const count = item.affectedCount;
  return {
    heading: status + ' · ' + (decision(item) ? item.decision || item.action : item.action),
    impact: decision(item)
      ? item.impact
      : (item.impact ? item.impact + ' blocks ' : 'Affects ') + count + ' ' + (count === 1 ? 'session.' : 'sessions.'),
    summary: [
      item.owner,
      Math.max(0, Math.floor((Date.now() - item.createdAt) / 60000)) + ' min blocked',
      item.lastAttemptAt !== undefined ? 'Last attempt ' + time(item.lastAttemptAt) : 'No attempts yet',
    ].join(' · '),
    retry: item.nextRetryAt !== undefined ? 'Automatic retry at ' + time(item.nextRetryAt) : 'No retry scheduled',
  };
}

export function focusedBlocker({ request, snapshot }: State) {
  if (!request) return;
  const item = snapshot?.items.find(
    (row) =>
      row.id === request.requestId &&
      row.sessionId === request.sessionId &&
      (request.workspaceId === undefined || row.workspaceId === request.workspaceId),
  );
  const changed = !!item && item.revision !== request.revision;
  return {
    loading: !snapshot,
    changed,
    item: changed ? undefined : item,
    owner: item?.owner,
    revision: item?.revision,
  };
}

/** One mount, one authority. Older replies cannot restore a discarded snapshot. */
export function blockerReader(invoke?: Invoke) {
  let current: State = { busy: false };
  let consumed: State['request'];
  let generation = 0;
  const listeners = new Set<() => void>();
  function publish(state: State) {
    current = state;
    for (const listener of listeners) listener();
  }
  function call(method: Action | 'snapshot', input: Record<string, unknown>) {
    return invoke?.({ mount: { scope: 'host' }, service: 'blockers.home', method, input });
  }
  async function refresh(notice?: string) {
    const run = ++generation;
    publish({ ...current, busy: true });
    let snapshot: Snapshot = unavailable;
    try {
      const result = (await call('snapshot', {})) as Snapshot | undefined;
      if (result && (result.coverage === 'complete' || result.coverage === 'partial') && Array.isArray(result.items))
        snapshot = result;
    } catch {
      /* Never display old data after access or connection loss. */
    }
    if (run === generation) publish({ request: current.request, snapshot, busy: false, notice });
  }
  async function act(item: HomeBlocker, method: Action) {
    if (
      current.busy ||
      (current.request && focusedBlocker(current)?.item !== item) ||
      !current.snapshot?.items.includes(item) ||
      (method === 'retryNow' && !item.canRetry) ||
      (method === 'resolve' && !item.canResolve)
    )
      return;
    if (method === 'details' && current.details?.id === item.id) {
      publish({ ...current, details: undefined });
      return;
    }
    const run = ++generation;
    publish({ ...current, busy: true, notice: undefined });
    try {
      const result = (await call(method, { blockerId: item.id, expectedRevision: item.revision })) as BlockerReply;
      if (run !== generation) return;
      if (!result) return refresh('This action is unavailable.');
      if (result.status === 'accepted' && method === 'details') {
        publish({
          ...current,
          busy: false,
          details: {
            id: item.id,
            lines: [
              ...(item.decision ? [decision(item) ? item.action : item.decision] : []),
              ...(result.events ?? []).map((event) => time(event.timestamp) + ' · ' + event.type),
            ],
          },
        });
        return;
      }
      /* A resolved request is finished: return to the list instead of calling it unavailable. */
      if (result.status === 'accepted' && method === 'resolve') current = { ...current, request: undefined };
      await refresh(
        result.status === 'conflict'
          ? 'This blocker changed. Review it again.'
          : result.status === 'accepted'
            ? undefined
            : 'This action is unavailable.',
      );
    } catch {
      if (run === generation) await refresh('Could not confirm the result. Check the latest status.');
    }
  }
  return {
    act,
    refresh,
    open(request: State['request'], consume?: () => void) {
      if (!request || request === consumed) return;
      consumed = request;
      current = { request, busy: true };
      consume?.();
      return refresh();
    },
    /** An explicit press on a changed request moves the review to the latest revision of that same request. */
    async reload() {
      const changed = focusedBlocker(current)?.changed;
      await refresh();
      const revision = focusedBlocker(current)?.revision;
      if (changed && current.request && !current.busy && revision !== undefined)
        publish({ ...current, request: { ...current.request, revision } });
    },
    back(this: void) {
      publish({ ...current, request: undefined });
    },
    read: () => current,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export function useBlockers(
  {
    requestIntent,
    onRequestConsumed,
    homeInvoke,
    homeRevision,
    dashboardApi,
    sessionId,
  }: BlockerRequestProps & {
    homeInvoke?: Invoke;
    homeRevision?: number;
    dashboardApi?: { key: string };
    sessionId: string | null;
  },
  attention: boolean,
) {
  const reader = useMemo(() => blockerReader(homeInvoke), [homeInvoke, dashboardApi?.key, sessionId]);
  const state = useSyncExternalStore(reader.subscribe, reader.read, reader.read);
  useEffect(() => {
    void reader.open(requestIntent, onRequestConsumed);
  }, [reader, requestIntent, onRequestConsumed]);
  useEffect(() => {
    if (!reader.read().request || reader.read().snapshot) void reader.refresh();
  }, [reader, homeRevision]);
  const coverage = state.snapshot?.coverage;
  return {
    ...state,
    focus: focusedBlocker(state),
    back: reader.back,
    reload: () => reader.reload(),
    act: reader.act,
    refresh: () => reader.refresh(),
    warning: attention
      ? undefined
      : coverage === 'unavailable'
        ? 'Blockers unavailable.'
        : coverage === 'partial'
          ? 'Some blockers are unavailable.'
          : undefined,
    items: state.snapshot?.items.filter((item) => decision(item) === attention) ?? [],
  };
}
