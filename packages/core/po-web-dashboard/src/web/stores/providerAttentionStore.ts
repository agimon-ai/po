import { hostRevisionTopic, hubRevision, subscribeHubRevision } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { ProviderAuthSummary } from '../../types/auth';
import { listProviders } from '../lib/authApi';
import { readModelTiers } from '../lib/settingsApi';
import { isConnectedModel, modelTiersReady } from '../lib/setupChecklist';

/**
 * Whether the host's providers need the person: true once the list reads with no chat model
 * connected, false once one is, and undefined while unread or unreadable, so an outage never
 * raises a false alarm. The Providers page publishes what it lists; the Settings menu reads it.
 */
export const providerAttentionStore = new Store<{ needsAction: boolean | undefined }>({ needsAction: undefined });

/** No chat model connected: Po cannot answer until the person connects a provider. */
export function providersNeedAction(providers: readonly ProviderAuthSummary[]): boolean {
  return !providers.some(isConnectedModel);
}

export function publishProviderAttention(providers: readonly ProviderAuthSummary[] | undefined): void {
  const needsAction = providers === undefined ? undefined : providersNeedAction(providers);
  if (providerAttentionStore.state.needsAction === needsAction) return;
  providerAttentionStore.setState(() => ({ needsAction }));
}

/** Reads the host's providers on mount and on each providers revision, then answers whether they need the person. */
function useProviderRevision() {
  const topic = hostRevisionTopic('providers');
  const revision = useSyncExternalStore(
    (listener) => subscribeHubRevision(topic, listener),
    () => hubRevision(topic),
    () => hubRevision(topic),
  );
  return revision;
}

/** Unknown or inaccessible tiers must not trigger a setup prompt. */
export function useModelTiersReady(): boolean | undefined {
  const revision = useProviderRevision();
  const [ready, setReady] = useState<boolean>();
  useEffect(() => {
    let current = true;
    void readModelTiers().then((result) => {
      if (current) setReady(result.ok ? modelTiersReady(result.tiers) : undefined);
    });
    return () => {
      current = false;
    };
  }, [revision]);
  return ready;
}

export function useProviderAttention(): boolean {
  const revision = useProviderRevision();
  const tiersReady = useModelTiersReady();
  useEffect(() => {
    let current = true;
    void listProviders().then((result) => {
      if (current) publishProviderAttention('providers' in result ? result.providers : undefined);
    });
    return () => {
      current = false;
    };
  }, [revision]);
  return useStore(providerAttentionStore, (state) => state.needsAction === true) || tiersReady === false;
}
