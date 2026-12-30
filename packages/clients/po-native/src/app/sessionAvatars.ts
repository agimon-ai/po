import {
  createSessionAvatarController,
  splitHostId,
  type SessionAvatarController,
  type SessionAvatarWant,
  type useRailEntries,
} from '@agimon-ai/po-web-dashboard/core';
import { useEffect, useMemo, useRef, useState } from 'react';

import { loadSessionAvatar } from '../services/hostActions';

const AVATAR_LOAD_TIMEOUT_MS = 15_000;

interface SharedAvatarRegistry {
  readonly controller: SessionAvatarController;
  readonly demands: Map<number, readonly SessionAvatarWant[]>;
  readonly listeners: Set<() => void>;
  urls: Readonly<Record<string, string>>;
}

let sharedRegistry: SharedAvatarRegistry | undefined;
let nextConsumerId = 1;

function getSharedRegistry(): SharedAvatarRegistry {
  if (sharedRegistry !== undefined) return sharedRegistry;
  const listeners = new Set<() => void>();
  const registry: SharedAvatarRegistry = {
    controller: createSessionAvatarController({
      load: (sessionId, iconVersion, signal) => loadSessionAvatar(sessionId, iconVersion, { signal }),
      loadTimeoutMs: AVATAR_LOAD_TIMEOUT_MS,
      onChange: (urls) => {
        registry.urls = urls;
        for (const listener of listeners) listener();
      },
    }),
    demands: new Map(),
    listeners,
    urls: {},
  };
  registry.controller.mount();
  sharedRegistry = registry;
  return registry;
}

function syncSharedDemands(registry: SharedAvatarRegistry): void {
  if (registry.demands.size === 0) {
    registry.controller.dispose();
    if (sharedRegistry === registry) sharedRegistry = undefined;
    return;
  }
  const merged = new Map<string, { version: string; candidates: string[] }>();
  for (const list of registry.demands.values()) {
    for (const demand of list) {
      let existing = merged.get(demand.key);
      if (existing === undefined) {
        existing = { version: demand.version, candidates: [] };
        merged.set(demand.key, existing);
      }
      for (const candidate of demand.candidates) {
        if (!existing.candidates.includes(candidate)) existing.candidates.push(candidate);
      }
    }
  }
  registry.controller.sync(
    Array.from(merged, ([key, { version, candidates }]) => ({
      key,
      version,
      candidates,
    })),
  );
}

/** @internal Test helper to reset the shared native avatar controller between unit tests. */
export function resetSessionAvatarsForTest(): void {
  if (sharedRegistry === undefined) return;
  sharedRegistry.demands.clear();
  sharedRegistry.listeners.clear();
  sharedRegistry.controller.dispose();
  sharedRegistry = undefined;
}

/** Each session's profile avatar as a data URI, keyed by session id. The web twin is po-web-dashboard's hook. */
export function useSessionAvatars(
  order: readonly string[],
  byId: ReturnType<typeof useRailEntries>,
): Readonly<Record<string, string>> {
  const consumerIdRef = useRef<number | null>(null);
  if (consumerIdRef.current === null) consumerIdRef.current = nextConsumerId++;
  const consumerId = consumerIdRef.current;

  const sessionToKey = new Map<string, string>();
  const wantedByKey = new Map<string, { version: string; candidates: string[] }>();
  for (const id of order) {
    const profile = byId[id]?.summary.profile;
    if (profile?.iconVersion === undefined) continue;
    const hostId = splitHostId(id)?.hostId ?? 'local';
    const key = `${hostId}:${profile.name}:${profile.iconVersion}`;
    sessionToKey.set(id, key);
    const existing = wantedByKey.get(key);
    if (existing !== undefined) existing.candidates.push(id);
    else wantedByKey.set(key, { version: profile.iconVersion, candidates: [id] });
  }
  const wanted: readonly SessionAvatarWant[] = Array.from(wantedByKey, ([key, { version, candidates }]) => ({
    key,
    version,
    candidates,
  }));
  const wantedKey = wanted.map(({ key, candidates }) => `${key}=${candidates.join(',')}`).join('\n');
  const [, bump] = useState(0);

  useEffect(() => {
    const registry = getSharedRegistry();
    const notify = () => bump((version) => version + 1);
    registry.listeners.add(notify);
    return () => {
      registry.listeners.delete(notify);
      registry.demands.delete(consumerId);
      syncSharedDemands(registry);
    };
  }, [consumerId]);

  useEffect(() => {
    const registry = getSharedRegistry();
    registry.demands.set(consumerId, wanted);
    syncSharedDemands(registry);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` is rebuilt each render; `wantedKey` tracks its content.
  }, [consumerId, wantedKey]);

  const snapshot = sharedRegistry?.urls ?? {};
  return useMemo(() => {
    const result: Record<string, string> = {};
    for (const [id, key] of sessionToKey) {
      const url = snapshot[key];
      if (url !== undefined) result[id] = url;
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above.
  }, [wantedKey, snapshot]);
}
