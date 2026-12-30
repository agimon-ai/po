import {
  PoSessionCollaborationSummaryContract,
  type ProtocolClient,
  type SessionCollaborationSummaryRef,
} from '@agimon-ai/po-core/sessionProtocol';
import { t, type ApiTransport } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useEffect } from 'react';

import { dashboardLogger } from '../lib/dashboardLogger';
import { splitHostId } from '../lib/hostIdentity';
import type { TeamHostActivity } from '../lib/sessionRailModel';
import { accountStore } from './accountStore';
import { sessionsStore } from './sessionsStore';

type Summary = Awaited<ReturnType<SessionCollaborationSummaryRef['readSummary']>>;
export const railSummaries = new Store<ReadonlyMap<string, Summary>>(new Map());
type HostRequest = (hostId: string | undefined) => ApiTransport | undefined;

function projection({ hostMode, activeActorIds, presentActorIds, grantActorIds, attention }: Summary): Summary {
  if (
    !['cloud', 'personal', 'team'].includes(hostMode) ||
    ![activeActorIds, presentActorIds, grantActorIds ?? []].every(
      (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string'),
    )
  )
    throw new Error('Invalid session summary');
  return {
    hostMode,
    activeActorIds,
    presentActorIds,
    ...(grantActorIds ? { grantActorIds } : {}),
    attention: attention.map(({ kind, mentionId, messageId, createdAt }) => ({
      kind,
      mentionId,
      messageId,
      createdAt,
    })),
  };
}

/** Poll host directories, never session routes or dormant runtimes. */
export function bindHostRailSummaries(ids: readonly string[], request: HostRequest) {
  const hosts = new Map<string | undefined, Map<string, string>>();
  for (const id of ids) {
    const key = splitHostId(id);
    const rooms = hosts.get(key?.hostId) ?? new Map<string, string>();
    rooms.set(key?.localId ?? id, id);
    hosts.set(key?.hostId, rooms);
  }
  const controller = new AbortController();
  const { signal } = controller;
  const owned = new Map<string, Summary>();
  function replace(keys: Iterable<string>, updates: Map<string, Summary>) {
    const next = new Map(railSummaries.state);
    for (const id of keys) {
      // An admitted protocol binding may have supplied a newer value.
      if (next.has(id) && next.get(id) !== owned.get(id)) continue;
      next.delete(id);
      owned.delete(id);
      const value = updates.get(id);
      if (value) {
        next.set(id, value);
        owned.set(id, value);
      }
    }
    railSummaries.setState(() => next);
  }
  for (const [host, rooms] of hosts) {
    const locals = [...rooms.keys()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener('abort', () => clearTimeout(timer));
    async function refresh() {
      for (let start = 0; start < locals.length; start += 50) {
        if (signal.aborted) return;
        const batch = locals.slice(start, start + 50);
        const updates = new Map<string, Summary>();
        try {
          const query = new URLSearchParams();
          for (const id of batch) query.append('sessionId', id);
          const response = await request(host)?.('/api/session-summaries?' + query.toString(), {
            method: 'GET',
            signal,
            cache: 'no-store',
          });
          if (response?.ok) {
            const { summaries } = (await response.json()) as { summaries: (Summary & { sessionId: string })[] };
            for (const row of summaries) {
              if (batch.includes(row.sessionId)) updates.set(rooms.get(row.sessionId)!, projection(row));
            }
          }
        } catch (error) {
          if (signal.aborted) return;
          dashboardLogger.warn('Could not refresh host rail summaries', { error });
          updates.clear();
        }
        if (signal.aborted) return;
        replace(
          batch.map((id) => rooms.get(id)!),
          updates,
        );
      }
      timer = setTimeout(refresh, 30000);
    }
    void refresh();
  }
  return () => {
    controller.abort();
    replace(owned.keys(), new Map());
  };
}

export function useHostRailSummaries(request: HostRequest) {
  const owner = useStore(accountStore, (state) => state.draftOwnerKey);
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const ids = useStore(sessionsStore, (state) =>
    JSON.stringify(state.order.filter((id) => state.byId[id] && state.byId[id].attach !== 'refused').sort()),
  );
  useEffect(() => bindHostRailSummaries(JSON.parse(ids) as string[], request), [owner, epochs, ids, request]);
}

/** Use the admitted route only. A background socket would wake a sleeping session. */
export function bindRailSummary(client: ProtocolClient, id: string, localId: string) {
  let stopped = false;
  let previous: Summary | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (!previous || railSummaries.state.get(id) !== previous) return;
    const next = new Map(railSummaries.state);
    next.delete(id);
    railSummaries.setState(() => next);
  };
  const refresh = async () => {
    try {
      const ref = await client.get(PoSessionCollaborationSummaryContract, { sessionId: localId });
      try {
        if (stopped) return;
        const summary = await ref.readSummary({});
        if (stopped) return;
        previous = summary;
        railSummaries.setState((current) => new Map(current).set(id, summary));
        timer = setTimeout(refresh, 30000);
      } finally {
        ref.release();
      }
    } catch (error) {
      if (stopped) return;
      dashboardLogger.warn('Could not refresh the session rail summary', { error });
      clear();
    }
  };
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clear();
  };
}

export function cloudTeamActivity(
  hostId: string,
  name: string,
  sessions: readonly { id: string; name?: string }[],
  summaries: ReadonlyMap<string, Summary>,
  issuer: string,
  people: readonly { userId?: string }[],
): TeamHostActivity[] {
  const rows: TeamHostActivity['sessions'][number][] = [];
  for (const session of sessions) {
    if (splitHostId(session.id)?.hostId !== hostId) continue;
    const summary = summaries.get(session.id);
    if (summary?.hostMode !== 'cloud') return [];
    const active = new Set(summary.activeActorIds);
    const subjects = new Set<string>();
    for (const { userId } of people) {
      if (userId && active.has(JSON.stringify([issuer, userId]))) subjects.add(userId);
    }
    rows.push({ id: session.id, name: session.name || session.id, subjects });
  }
  return rows.length ? [{ hostId, name, kind: 'cloud', sessions: rows }] : [];
}

/** Session grants include offline readers. Presence is keyed by actor, not device. */
export function hasOtherSessionActor(summary: Summary | undefined, actorId: string) {
  return (
    !!summary &&
    [summary.grantActorIds, summary.activeActorIds, summary.presentActorIds].some((ids) =>
      ids?.some((id) => id !== actorId),
    )
  );
}

/** Never label an unknown audience as private, or detach a nested row from its parent. */
export function groupRailSessions<T extends { id: string; nested: boolean }>(
  rows: readonly T[],
  summaries: ReadonlyMap<string, Summary>,
) {
  const headings = new Map<string, 'personal' | 'shared'>();
  const flat = { data: rows, headings };
  const personal: T[] = [];
  const shared: T[] = [];
  let previous: T[] | undefined;
  for (const row of rows) {
    const summary = summaries.get(row.id);
    if (!summary || (summary.hostMode !== 'personal' && !summary.grantActorIds)) return flat;
    const group = summary.hostMode === 'personal' || !summary.grantActorIds?.length ? personal : shared;
    if (row.nested && previous !== group) return flat;
    group.push(row);
    previous = group;
  }
  if (!personal[0] || !shared[0]) return flat;
  headings.set(personal[0].id, 'personal');
  headings.set(shared[0].id, 'shared');
  return { data: [...personal, ...shared], headings };
}

export function useRailAudience(id: string, includeVisibility = true) {
  const summary = useStore(railSummaries, (state) => state.get(id));
  if (!summary) return '';
  const grants = summary.grantActorIds;
  const audience =
    summary.hostMode === 'personal' || grants?.length === 0
      ? t('webDashboard.rail.private', 'Private to you')
      : grants
        ? t('webDashboard.rail.shared', 'Shared · {count} people', { count: new Set(grants).size })
        : '';
  const count = new Set(summary.activeActorIds).size;
  const mentions = summary.attention.filter((item) => item.kind === 'mention').length;
  return [
    includeVisibility && audience,
    count > 1 ? t('webDashboard.rail.activePeople', '{count} active', { count }) : '',
    mentions ? t('webDashboard.rail.mentions', '@mentions: {count}', { count: mentions }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
