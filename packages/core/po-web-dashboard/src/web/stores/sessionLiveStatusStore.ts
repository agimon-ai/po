import type { SessionLiveStatus } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useMemo } from 'react';

import { splitHostId } from '../lib/hostIdentity';
import { accountStore } from './accountStore';
import { sessionsStore } from './sessionsStore';

/** Admission to the rail grants read access, not permission to steer. */
export function resolveSessionLiveStatus(id: string): SessionLiveStatus {
  const { byId, hostAuthOwnerEpochs, hydrated } = sessionsStore.state;
  const { checked, draftOwnerKey } = accountStore.state;
  const host = splitHostId(id)?.hostId ?? 'default';
  const authGeneration = [draftOwnerKey ?? 'local', host, hostAuthOwnerEpochs?.[host] ?? 0].join(':');
  const meta = byId[id];
  const denied = meta?.attach === 'refused' || (!meta && hydrated);
  const connected = meta?.attach === 'attached' && !meta.summary.dormant;
  return {
    authGeneration,
    connection: connected ? 'connected' : meta?.attach === 'connecting' ? 'reconnecting' : meta ? 'offline' : 'unknown',
    freshness: connected ? 'live' : meta ? 'stale' : 'unknown',
    authorization: denied
      ? 'denied'
      : !checked || !meta
        ? 'unknown'
        : !connected
          ? 'cached-authorized'
          : meta.canInteract
            ? 'interactive'
            : 'read-only',
  };
}
export function useSessionLiveStatus(id: string | null) {
  const host = splitHostId(id ?? '')?.hostId ?? 'default';
  const epoch = useStore(sessionsStore, (s) => s.hostAuthOwnerEpochs?.[host]);
  const phase = useStore(sessionsStore, (s) => (id ? s.byId[id]?.attach : null));
  const dormant = useStore(sessionsStore, (s) => (id ? s.byId[id]?.summary.dormant : null));
  const allowed = useStore(sessionsStore, (s) => (id ? s.byId[id]?.canInteract : null));
  const hydrated = useStore(sessionsStore, (s) => s.hydrated);
  const account = useStore(accountStore, (s) => s);
  return useMemo(
    () => (id ? resolveSessionLiveStatus(id) : undefined),
    [id, epoch, phase, dormant, allowed, hydrated, account],
  );
}
