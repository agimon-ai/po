import { sessionApiPath } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import type { SessionSummary } from '../../types/hub';
import { splitHostId } from '../lib/hostIdentity';
import { type SessionMeta, sessionsStore } from './sessionsStore';

type Details = Partial<Pick<SessionSummary, 'git' | 'updatedAt'>>;
type Entries = Record<string, SessionMeta>;

export function savedRailTargets(
  order: readonly string[],
  entries: Entries,
  active: string | null,
  workspace: string | null,
  pins: readonly string[],
) {
  const eligible = order.filter((id) => {
    const meta = entries[id];
    return meta?.summary.dormant && meta.summary.workspaceId && meta.attach !== 'offline' && meta.attach !== 'refused';
  });
  const available = new Set(eligible);
  const priority = [...(active ? [active] : []), ...pins].filter((id) => available.has(id));
  return [
    ...new Set([...priority, ...eligible.filter((id) => entries[id]?.summary.workspaceId === workspace), ...eligible]),
  ].slice(0, 12);
}

export async function readSavedRail(ids: string[], signal: AbortSignal) {
  const result = new Map<string, Details>();
  let next = 0;
  async function read() {
    while (!signal.aborted) {
      const id = ids[next++];
      if (!id) return;
      try {
        const response = await browserTransport.fetch(`${sessionApiPath(id)}/summary`, { signal, cache: 'no-store' });
        if (!response.ok) continue;
        const { git, updatedAt } = (await response.json()) as Details;
        result.set(id, {
          ...(typeof git?.branch === 'string' && typeof git.dirty === 'boolean'
            ? { git: { branch: git.branch, dirty: git.dirty } }
            : {}),
          ...(typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) ? { updatedAt } : {}),
        });
      } catch {
        // Optional on older hosts. Never revive a session to fill missing fields.
      }
    }
  }
  await Promise.all([read(), read()]);
  return result;
}

export function useSavedRailEntries(
  order: readonly string[],
  entries: Entries,
  active: string | null,
  workspace: string | null,
  pins: readonly string[],
  owner: string | null,
) {
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const ids = savedRailTargets(order, entries, active, workspace, pins);
  // Wake changes the read set, not the identity of a saved row.
  const keys = useMemo(() => {
    const result = new Map<string, string>();
    for (const id of order) {
      const meta = entries[id];
      if (!meta?.summary.workspaceId || meta.attach === 'refused' || meta.attach === 'offline') continue;
      const epoch = epochs?.[splitHostId(id)?.hostId ?? 'default'] ?? 0;
      result.set(id, JSON.stringify([owner, epoch, id, meta.summary.workspaceId, meta.summary.createdAt]));
    }
    return result;
  }, [order, entries, owner, epochs]);
  const [saved, setSaved] = useState(() => new Map<string, Details>());
  const identities = JSON.stringify([...keys.values()]);
  useEffect(() => {
    const valid = new Set(JSON.parse(identities) as string[]);
    setSaved((previous) => {
      const next = new Map([...previous].filter(([key]) => valid.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [identities]);
  const targets = JSON.stringify(ids.map((id) => [id, keys.get(id)]));
  useEffect(() => {
    const requested = new Map(JSON.parse(targets) as [string, string][]);
    if (!requested.size) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void readSavedRail([...requested.keys()], controller.signal).then((details) => {
        if (controller.signal.aborted) return;
        setSaved((previous) => {
          const next = new Map(previous);
          for (const [id, fields] of details) {
            const key = requested.get(id)!;
            const base = previous.get(key);
            if (base?.updatedAt && fields.updatedAt && Date.parse(fields.updatedAt) < Date.parse(base.updatedAt))
              continue;
            next.set(key, { ...base, ...fields });
          }
          return next;
        });
      });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [targets]);
  return useMemo(() => {
    if (!saved.size) return entries;
    const next = { ...entries };
    for (const [id, key] of keys) {
      const details = saved.get(key);
      if (!details) continue;
      const meta = entries[id]!;
      const summary = { ...meta.summary };
      if (!summary.git && details.git) summary.git = details.git;
      if (details.updatedAt && !(Date.parse(summary.updatedAt) >= Date.parse(details.updatedAt)))
        summary.updatedAt = details.updatedAt;
      next[id] = { ...meta, summary };
    }
    return next;
  }, [entries, keys, saved]);
}
