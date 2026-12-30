import { t } from '@agimon-ai/po-core/native';
import type { ComposerCapture, WebPluginContextItem } from '@agimon-ai/po-core/web';
import { childDraftStore } from '@agimon-ai/po-native-dashboard';
import {
  changedSessionIds,
  sessionsStore,
  splitHostId,
  traceStore,
  purgeAllOutbox,
  setOutboxAccount,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import { accountGeneration } from '../../services/accountClient';
import { type CloudHostRecord, isCloudHost, removeCloudHostsFor } from '../../services/cloudHosts';
import { nativeComposerDrafts } from '../../services/nativeComposerDrafts';
import { nativeLogger } from '../../services/nativeLogger';
import { clientHomeCache, clientHostChoicePreference } from '../clientStorage';
import { createHostConnection } from '../controllers/hostConnection';
import type { HostRuntimeState } from '../hostRuntimes';
import { syncCoordinationAdmissions } from '../orgChart';
import { nativeStatus } from '../routes/shared';
import type { AppNavigation } from '../routes/types';

export const drawerPreference = clientHostChoicePreference;
export const drawerNamespace = (host: HostRuntimeState['host']) =>
  isCloudHost(host) ? JSON.stringify([host.person.issuer, host.person.subject, host.networkId]) : 'paired';

/** The computers this phone trusts, and the unsent drafts that belong to the account using it. */
function useIdentityValue(navigation: AppNavigation) {
  const [composer] = useState(() => ({
    text: traceStore('composerDrafts', new Store<Record<string, string>>({})),
    captures: new Store<Record<string, ComposerCapture[]>>({}),
    contexts: new Store<Record<string, WebPluginContextItem[]>>({}),
  }));
  const [connection] = useState(() =>
    createHostConnection({
      select: drawerPreference.select,
      namespace: drawerNamespace,
      onStates: syncCoordinationAdmissions,
    }),
  );
  const states = useStore(connection.store, (state) => state.states);
  const savedHostId = states.length === 1 ? states[0]?.host.id : undefined;
  useEffect(() => {
    connection.clearRestoreReason();
  }, [savedHostId]);

  useEffect(() => {
    const auth = accountGeneration.subscribe(() => {
      connection.choose();
      childDraftStore.clear();
      for (const store of Object.values(composer)) store.setState(() => ({}));
      for (const { host, runtime } of connection.current()?.snapshot() ?? []) {
        runtime?.discardCloudReturn?.();
        setOutboxAccount(host.id, null);
      }
      void Promise.all([nativeComposerDrafts.purge(), clientHomeCache.purgeAll(), purgeAllOutbox()]).catch(() =>
        nativeLogger.warn('[po-native] account draft purge failed'),
      );
    });
    let previous = sessionsStore.state;
    const rail = sessionsStore.subscribe(() => {
      const next = sessionsStore.state;
      const changed = changedSessionIds(previous, next);
      previous = next;
      for (const id of changed) {
        const status = nativeStatus(id);
        if (!next.byId[id] || status.authorization === 'denied') {
          childDraftStore.clearOwner(id);
          childDraftStore.clearSource(id);
        } else {
          childDraftStore.retainGeneration(splitHostId(id)?.hostId ?? 'default', status.authGeneration);
          childDraftStore.retainSourceGeneration(id, status.authGeneration);
        }
      }
    });
    return () => {
      auth.unsubscribe();
      rail.unsubscribe();
      childDraftStore.clear();
    };
  }, []);

  const connectCloud = useCallback(
    async (host: CloudHostRecord) => {
      const manager = connection.current();
      if (!manager) throw new Error(t('native.app.starting', 'Po is still starting. Try again in a moment.'));
      // The manager keeps a running cloud host; asking again for the same record would only restart it.
      const states = manager.snapshot();
      const generation = accountGeneration.state;
      const returns = await Promise.all(
        states.flatMap(({ runtime }) => (runtime?.resumeCloudSession ? [runtime.resumeCloudSession(host)] : [])),
      );
      if (manager !== connection.current() || generation !== accountGeneration.state) return;
      const sessionId = returns.find(Boolean);
      if (sessionId && navigation.isReady() && sessionsStore.state.byId[sessionId]) {
        navigation.navigate('Session', { sessionId, title: t('native.app.session', 'Session') });
      }
      if (states.some((state) => state.host.id === host.id && state.runtime)) return;
      // Choosing Po Cloud is the moment to ask for notifications; saved cloud hosts reconnect silently.
      await manager.connect(host, undefined, true);
    },
    [navigation],
  );

  /** After signing out of hosted Po Cloud: stop and forget its cloud hosts, so the next sign-in picks a team afresh. */
  const forgetCloud = useCallback(async (issuer: string) => {
    const manager = connection.current();
    const running = (manager?.snapshot() ?? []).filter(
      ({ host }) => isCloudHost(host) && host.person.issuer === issuer,
    );
    for (const { host } of running) {
      await manager?.forget(host.id, false);
    }
    await removeCloudHostsFor(issuer);
  }, []);
  return useMemo(
    () => ({ connection, composer, connectCloud, forgetCloud }),
    [connection, composer, connectCloud, forgetCloud],
  );
}

const IdentityContext = createContext<ReturnType<typeof useIdentityValue> | undefined>(undefined);

export function useIdentity() {
  const identity = useContext(IdentityContext);
  if (!identity) throw new Error('useIdentity must be used inside IdentityProvider.');
  return identity;
}

/** Its value never changes, so host updates re-render only the components that read the connection store. */
export function IdentityProvider({ navigation, children }: { navigation: AppNavigation; children: ReactNode }) {
  return <IdentityContext.Provider value={useIdentityValue(navigation)}>{children}</IdentityContext.Provider>;
}
