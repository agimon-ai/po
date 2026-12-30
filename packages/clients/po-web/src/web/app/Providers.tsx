import { webPlugin as advancedWebPlugin } from '@agimon-ai/po-template-advanced/webClient';
import { webPlugin as desktopWebPlugin } from '@agimon-ai/po-template-desktop/webClient';
import { webPlugin as elegantWebPlugin } from '@agimon-ai/po-template-elegant/webClient';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import {
  ACCOUNT_JOURNEY_ENABLED,
  teamPageUrl,
  bindBundledWebTemplates,
  bindDashboardReadOnlyTranscriptWatcher,
  bindDashboardTranscriptWatcher,
  sessionModes,
} from '@agimon-ai/po-web-dashboard';
import {
  composerActorId,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  onComposerSubmitted,
} from '@agimon-ai/po-web-dashboard';
import { restoreLivePushRegistration } from '@agimon-ai/po-web-dashboard';
import { acquireModelContext, disposeModelContextAdapter } from '@agimon-ai/po-web-dashboard';
import { installWebPlugins, webPluginDiagnostics, webPluginsInstalled } from '@agimon-ai/po-web-dashboard';
import { restoreSealedSession, onSealedSignInRequired } from '@agimon-ai/po-web-dashboard';
import { invokeServerMethod, onHubConnected, sendFrame, sendHubFrame } from '@agimon-ai/po-web-dashboard';
import {
  closeTransientTab,
  completeNoticeNavigation,
  installSettingsReturnObserver,
  openTransientTab,
  sessionsStore,
  setNoticeNavigationHandler,
} from '@agimon-ai/po-web-dashboard';
import { onCaptureStatus } from '@agimon-ai/po-web-dashboard';
import { InAppNoticeHost } from '@agimon-ai/po-web-dashboard/views';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { ACCOUNT_RELAY_ENABLED, CLOUD_HOST_ID } from '../../types/cloud';
import { createAccountRelays } from '../lib/accountRelay';
import { clientLogger } from '../lib/clientLogger';
import { bindCloudSessionDrop, cloudRequest, setCloudOrg } from '../lib/cloudPageStore';
import {
  WebPluginPackagesContext,
  focusSessionWebPlugins,
  needsVerifiedShellReload,
  startSessionWebPluginRuntime,
} from '../lib/pluginRuntime';
import { initShellContext } from '../lib/shellContext';
import { routeTree } from '../routes/routeTree';
import { startRelayRuntime } from './relayRuntime';
import {
  createSelfHostBridge,
  createStaticCompositions,
  isSelfHostPage,
  SELF_HOST_PLATFORM,
  selfHostCompositionSource,
  startSelfHostRuntime,
} from './selfHostRuntime';
import { dropHostSessions, startSessionRuntime } from './sessionRuntime';
import { watchLocalTranscriptReadOnly, watchSessionTranscript } from './sessionTranscriptWatch';
import { ConnectionStatus } from './StartupGate';
import { webPlugins, webPluginPackages } from './webPlugins.generated';

// Every bundled template renders before a composition loads; DEFAULT_TEMPLATE_ID picks Elegant.
bindBundledWebTemplates([elegantWebPlugin, advancedWebPlugin, desktopWebPlugin]);
bindDashboardTranscriptWatcher(watchSessionTranscript);
bindDashboardReadOnlyTranscriptWatcher(watchLocalTranscriptReadOnly);
// An account change on the Po Cloud page drops every cloud session's drafts, transcripts and tabs.
bindCloudSessionDrop(() => dropHostSessions(CLOUD_HOST_ID));

// Module scope: the registry is complete before the first render reads it.
// A collision between two installed plugins never blanks the page; it is
// resolved at install and reported here, once.
// Vite re-evaluates this module during development without replacing the
// registry module. Keep its live session and workspace mounts intact.
if (!webPluginsInstalled()) installWebPlugins(webPlugins);
for (const diagnostic of webPluginDiagnostics()) {
  clientLogger.warn(`web plugin '${diagnostic.pluginId}' ${diagnostic.kind}: ${diagnostic.message}`);
}

const router = createRouter({
  routeTree,
  // Session transcripts own their own scroll restoration (live bottom vs mid-transcript);
  // letting TanStack Router restore them copies scrollTop across session switches.
  scrollRestoration: ({ location }) => !location.pathname.startsWith('/session/'),
});

installSettingsReturnObserver(router);

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

/** What plugins reach the page through: the session and hub sockets, composer, modes and session tabs. */
const pluginHost = (): Parameters<typeof startSessionWebPluginRuntime>[0] => ({
  sendSessionFrame: sendFrame,
  sendHubFrame,
  invokeServerMethod,
  requestWithStepUp: fetchWithStepUp,
  onHubConnected,
  acquireModelContext,
  modes: sessionModes,
  composerActorId,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  onComposerSubmitted,
  onCaptureStatus,
  openSession: (sessionId) => {
    if (sessionsStore.state.byId[sessionId] === undefined) return;
    void router.navigate({ to: '/session/$sessionId', params: { sessionId } });
  },
  openSessionTab: (sessionId, tab) => {
    if (sessionsStore.state.byId[sessionId] === undefined) return;
    openTransientTab(sessionId, tab);
  },
  closeSessionTab: closeTransientTab,
});

export function Providers() {
  const [connection, setConnection] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    // Restore before mounting any API consumers, not just before opening sockets.
    let stopRuntime: (() => void) | undefined;
    let stopPlugins: (() => void) | undefined;
    let cancelled = false;
    const stop = () => {
      // Each stage runs even when the one before it throws.
      try {
        stopPlugins?.();
      } finally {
        stopPlugins = undefined;
        try {
          stopRuntime?.();
        } finally {
          stopRuntime = undefined;
          disposeModelContextAdapter();
        }
      }
    };
    // A self-hosted Worker's shell: its sign-in page admitted this page, and it has no local hub. Its plugins come
    // from the Worker's static composition.
    if (isSelfHostPage()) {
      const relays =
        ACCOUNT_RELAY_ENABLED && ACCOUNT_JOURNEY_ENABLED && teamPageUrl()
          ? createAccountRelays(cloudRequest, false, startRelayRuntime)
          : undefined;
      const bridge = createSelfHostBridge();
      initShellContext({ platform: SELF_HOST_PLATFORM, cloud: bridge });
      // A shell served from cache can outlive the owner cookie; signed out, the bridge goes to the sign-in page.
      void bridge
        .status()
        .then((account) => {
          if (cancelled || !account.signedIn) return;
          setCloudOrg(account.org);
          const compositions = createStaticCompositions();
          // The Worker serves session sockets only, so host-scoped plugin methods have no connection here.
          stopPlugins = startSessionWebPluginRuntime(
            { ...pluginHost(), hostMethods: false },
            selfHostCompositionSource(compositions),
          );
          stopRuntime = startSelfHostRuntime({
            plugins: {
              focus: (sessionId, workspaceId) => {
                void compositions()
                  .then(({ session }) => focusSessionWebPlugins(sessionId, session, workspaceId))
                  .catch((error: unknown) => clientLogger.error('Po web plugins failed to mount.', error));
              },
            },
          });
          void relays?.refresh(account);
          setConnection('ready');
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          clientLogger.error('Po sign-in status failed.', error);
          stop();
          setConnection('error');
        });
      return () => {
        cancelled = true;
        relays?.stop();
        stop();
        setCloudOrg(undefined);
      };
    }
    initShellContext();
    const stopSignInWatch = onSealedSignInRequired(() => {
      stop();
      setConnection('error');
    });
    void restoreSealedSession()
      .then(async (restored) => {
        if (cancelled) return;
        if (!restored && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
          setConnection('error');
          return;
        }
        if (import.meta.env.PROD) {
          const reload = await needsVerifiedShellReload();
          if (cancelled) return;
          if (reload) {
            location.reload();
            return;
          }
        }
        stopPlugins = startSessionWebPluginRuntime(pluginHost());
        stopRuntime = startSessionRuntime();
        setConnection('ready');
        void restoreLivePushRegistration();
      })
      .catch((error: unknown) => {
        clientLogger.error('Cockpit connection failed.', error);
        if (cancelled) return;
        stop();
        setConnection('error');
      });
    return () => {
      cancelled = true;
      stopSignInWatch();
      stop();
    };
  }, []);

  useEffect(() => {
    setNoticeNavigationHandler((intent) => {
      if (sessionsStore.state.byId[intent.sessionId] === undefined) return completeNoticeNavigation(intent);
      void router
        .navigate({ to: '/session/$sessionId', params: { sessionId: intent.sessionId } })
        .catch(() => completeNoticeNavigation(intent));
    });
    return () => setNoticeNavigationHandler(undefined);
  }, []);

  if (connection !== 'ready') {
    return <ConnectionStatus status={connection} />;
  }

  return (
    <TooltipProvider>
      <WebPluginPackagesContext value={webPluginPackages}>
        <RouterProvider router={router} />
        <InAppNoticeHost />
      </WebPluginPackagesContext>
    </TooltipProvider>
  );
}
