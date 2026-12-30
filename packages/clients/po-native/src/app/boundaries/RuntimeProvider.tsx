import { t } from '@agimon-ai/po-core/native';
import { childDraftStore } from '@agimon-ai/po-native-dashboard';
import {
  pauseReconnects,
  resumeReconnects,
  splitHostId,
  configureOfflineOutboxStorage,
  setOutboxAccount,
  purgeOutboxForAuthority,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { addNetworkStateListener } from 'expo-network';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Alert, AppState } from 'react-native';
import { randomBytes } from 'react-native-quick-crypto';

import { homePageRoute } from '../../components/homeApps';
import { renewGrantsOnOpen } from '../../services/accountClient';
import { loadCloudHosts } from '../../services/cloudHosts';
import { loadHosts } from '../../services/deviceTrust';
import { useSessionActivity } from '../../services/liveActivity';
import { nativeComposerDrafts } from '../../services/nativeComposerDrafts';
import { nativeLogger } from '../../services/nativeLogger';
import { setNativeForegroundBannerPresenter, startNativePushRouting } from '../../services/nativePush';
import { NativeRealtimeHost } from '../../services/nativeRealtime';
import { createNativeAudioSession } from '../../services/nativeVoice';
import { clearHostActivityLoads, setActivityLoad } from '../activityLoads';
import { autoUpdatesStore, loadAutoUpdates } from '../appUpdates';
import { clientHomeCache, clientOfflineOutboxStorage } from '../clientStorage';
import { startAppResume } from '../controllers/appLifecycle';
import { createBoot } from '../controllers/boot';
import { createOverlays } from '../controllers/overlays';
import { createSessionTaps } from '../controllers/sessionTaps';
import { createHostRuntimes, type HostRuntimes } from '../hostRuntimes';
import { applyAccountEvictions } from '../HostsRoutes';
import { bindAppVoice } from '../liveRuntime';
import { messageOf } from '../messageOf';
import { syncCoordinationAdmissions } from '../orgChart';
import { appLifecycle, sessionStores } from '../routes/shared';
import type { AppNavigation } from '../routes/types';
import { SHARED_ACCESS_ENABLED } from '../sharedAccess';
import { useNativeRailSummaries } from '../useNativeRailSummaries';
import { drawerNamespace, drawerPreference, useIdentity } from './IdentityProvider';
import { usePairing } from './PairingController';

/** A computer removed from the account on another phone leaves this one too, whatever screen is open. */
function followAccountRemovals(manager: HostRuntimes | undefined) {
  void applyAccountEvictions(manager).catch((error: unknown) => {
    // A failed roster read never forgets anything; the next open or foreground tries again.
    nativeLogger.warn('Account removals deferred:', error instanceof Error ? error.message : String(error));
  });
}

/** Everything that runs behind the screens: voice, saved hosts, reconnects, taps and the focused session. */
function useRuntimeValue(navigation: AppNavigation) {
  const { connection, composer } = useIdentity();
  const pairing = usePairing();
  useNativeRailSummaries();
  const [nativeAudio] = useState(createNativeAudioSession);
  // Offline outbox items persist in app-private SQLite, so a prompt queued offline survives a relaunch (plan 7.2).
  useEffect(() => {
    void configureOfflineOutboxStorage(clientOfflineOutboxStorage).catch((error: unknown) =>
      nativeLogger.warn('[po-native] offline outbox storage unavailable', error),
    );
  }, []);
  const [nativeRealtime] = useState(
    () =>
      new NativeRealtimeHost(
        () => randomBytes(24).toString('hex'),
        () => nativeAudio.prepareRealtime(),
      ),
  );
  const runNativeVoice = nativeRealtime.runVoice;
  useEffect(() => {
    const unbind = bindAppVoice({ nativeAudio, nativeRealtime: nativeRealtime.factory, runNativeVoice });
    return () => {
      unbind();
      void Promise.all([nativeRealtime.close(), nativeAudio.close()]).catch((error: unknown) =>
        nativeLogger.warn('Native audio cleanup failed:', error),
      );
    };
  }, [nativeAudio, nativeRealtime, runNativeVoice]);
  const [overlays] = useState(createOverlays);
  const [boot] = useState(() =>
    createBoot({
      connection,
      loadHosts,
      loadCloudHosts,
      restoreChoice: drawerPreference.restore,
      namespace: drawerNamespace,
      onHydrated: followAccountRemovals,
      onFailure: pairing.fail,
    }),
  );
  const hostStates = useStore(connection.store, (state) => state.states);
  const trustLoaded = useStore(boot.store, (state) => state.trustLoaded);
  const [taps] = useState(() =>
    createSessionTaps({
      connection,
      lifecycle: appLifecycle,
      openSession: (route) => navigation.navigate('Session', route),
      openObjectives: (hostRef) => navigation.navigate('Page', homePageRoute(hostRef, 'objectives')),
      onNotice: overlays.present,
      setPresenter: setNativeForegroundBannerPresenter,
      startRouting: startNativePushRouting,
    }),
  );
  const [focusedSession] = useState(() => new Store<string | null>(null));
  const sessionActivity = useSessionActivity(useStore(focusedSession), hostStates, trustLoaded);

  useEffect(() => {
    if (!trustLoaded) return;
    const hostIds = new Set(hostStates.map(({ host }) => host.id));
    const retain = <T,>(drafts: Record<string, T>): Record<string, T> => {
      const entries = Object.entries(drafts).filter(([sessionId]) => {
        const hostId = splitHostId(sessionId)?.hostId;
        return hostId === undefined || hostIds.has(hostId);
      });
      return entries.length === Object.keys(drafts).length ? drafts : Object.fromEntries(entries);
    };
    for (const store of Object.values(composer)) store.setState(retain);
  }, [hostStates, trustLoaded, composer]);

  useEffect(
    () =>
      startAppResume({
        lifecycle: appLifecycle,
        launchedInBackground: AppState.currentState === 'background',
        onNetworkChange: addNetworkStateListener,
        hosts: connection.current,
        pauseReconnects,
        resumeReconnects,
        renewGrants: renewGrantsOnOpen,
        onInactive: () => {
          overlays.clearNotices();
          sessionStores.evict();
        },
        onActive: () => followAccountRemovals(connection.current()),
      }).stop,
    [],
  );

  useEffect(() => {
    const { stop } = boot.start((running) =>
      createHostRuntimes({
        lifecycle: appLifecycle,
        onRelayEnded: () => {
          if (!SHARED_ACCESS_ENABLED || !running() || !navigation.isReady()) return;
          overlays.closeDrawer();
          navigation.resetRoot({ index: 0, routes: [{ name: 'ConnectionEnded' }] });
        },
        beforeForget: (id, reason) => {
          if (connection.store.state.choice === id) connection.choose();
          overlays.forgetHost(id);
          childDraftStore.clearHost(id);
          setOutboxAccount(id, null);
          return Promise.all([
            sessionActivity.stopHost(id),
            reason === 'cloud' ? undefined : nativeComposerDrafts.purge(id),
            clientHomeCache.purgeHost(id),
            purgeOutboxForAuthority(id),
          ]).then(() => undefined);
        },
        changed: connection.report,
        activity: (hostId, owner, state) => {
          if (running()) setActivityLoad(hostId, owner, state);
        },
        clearActivity: (hostId) => {
          if (running()) clearHostActivityLoads(hostId);
        },
        onBundleUpdate(host, choice) {
          if (!running()) return;
          const apply = (action: () => Promise<void>) => {
            void action().catch((error: unknown) => {
              if (running())
                Alert.alert(
                  t('native.app.updateUnavailable', 'Update unavailable'),
                  messageOf(
                    error,
                    t('native.app.updateUnavailable.message', 'Your current version is still installed.'),
                  ),
                );
            });
          };
          void loadAutoUpdates().then(() => {
            if (!running()) return;
            if (autoUpdatesStore.state) return apply(choice.installOnNextStart);
            apply(async () => {
              await choice.installLater();
              if (running())
                Alert.alert(
                  t('native.app.updateAvailable', 'Po update available'),
                  t('native.app.updateAvailable.message', 'An update from {name} is ready.', {
                    name: host.displayName || host.label,
                  }),
                  [
                    { text: t('native.app.update.later', 'Later'), style: 'cancel' },
                    { text: t('native.app.update.now', 'Install now'), onPress: () => apply(choice.installNow) },
                  ],
                );
            });
          });
        },
      }),
    );
    return () => {
      pairing.stop();
      stop();
      syncCoordinationAdmissions([]);
    };
  }, []);

  const focusSession = useCallback((sessionId: string | null) => {
    if (sessionId !== null) {
      const selected = splitHostId(sessionId)?.hostId;
      for (const { host, runtime } of connection.current()?.snapshot() ?? []) {
        if (host.id !== selected) runtime?.discardCloudReturn?.();
      }
    }
    connection.current()?.open(sessionId);
    sessionStores.evict();
    focusedSession.setState(() => sessionId);
  }, []);
  const searchFiles = useCallback(
    (sessionId: string, query: string) =>
      connection.current()?.forSession(sessionId)?.searchFiles(sessionId, query) ?? Promise.resolve([]),
    [],
  );
  const wakeSession = useCallback(async (sessionId: string, options?: { silent?: boolean }) => {
    const runtime = connection.current()?.forSession(sessionId);
    if (!runtime) throw new Error(t('native.app.notConnectedError', 'Po on your computer is not connected.'));
    if (options) await runtime.wake(sessionId, options);
    else await runtime.wake(sessionId);
  }, []);
  return useMemo(
    () => ({
      boot,
      taps,
      overlays,
      focusedSession,
      nativeAudio,
      nativeRealtime,
      runNativeVoice,
      focusSession,
      searchFiles,
      wakeSession,
    }),
    [
      boot,
      taps,
      overlays,
      focusedSession,
      nativeAudio,
      nativeRealtime,
      runNativeVoice,
      focusSession,
      searchFiles,
      wakeSession,
    ],
  );
}

const RuntimeContext = createContext<ReturnType<typeof useRuntimeValue> | undefined>(undefined);

export function useRuntime() {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('useRuntime must be used inside RuntimeProvider.');
  return runtime;
}

/** Its value never changes, so host and session updates never re-render the navigators through it. */
export function RuntimeProvider({ navigation, children }: { navigation: AppNavigation; children: ReactNode }) {
  return <RuntimeContext.Provider value={useRuntimeValue(navigation)}>{children}</RuntimeContext.Provider>;
}
