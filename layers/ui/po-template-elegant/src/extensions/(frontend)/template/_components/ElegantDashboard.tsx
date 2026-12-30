import { t } from '@agimon-ai/po-core/web';
import type { WebTemplateContribution } from '@agimon-ai/po-core/web';
import {
  useDashboardRoute,
  sessionsStore,
  HOST_SLOTS,
  DashboardRendererProvider,
  type DashboardRenderers,
  watchDashboardTranscript,
} from '@agimon-ai/po-web-dashboard';
import {
  DialogOverlay,
  RefusedCard,
  CommandPalette,
  PluginSurface,
  ThreadView,
  ChildConversation,
  QuietTurn,
  QuietPortrait,
  SessionActivity,
  SessionTranscriptView,
} from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import type { ComponentProps } from 'react';

import { ElegantConversation } from './ElegantConversation';
import { ElegantSettings } from './ElegantSettings';

const presentation = {
  renderTurn: QuietTurn,
  replyPortrait: QuietPortrait,
  showThinking: false,
  scrollerClassName: 'px-[max(1rem,calc((100%-var(--po-col-width))/2))]',
};
export const renderers: DashboardRenderers = {
  childConversation: (ownerSessionId, spec) => (
    <ChildConversation
      {...presentation}
      ownerSessionId={ownerSessionId}
      spec={
        spec.identity.name.trim()
          ? spec
          : {
              ...spec,
              identity: { ...spec.identity, name: t('templateElegant.child.conversation', 'Child conversation') },
            }
      }
      watch={watchDashboardTranscript}
      variant="quiet"
    />
  ),
  thread: (id, threadId, options) => (
    <ThreadView
      sessionId={id}
      threadId={threadId}
      options={options}
      {...(!options?.compact && options?.limit === undefined ? presentation : {})}
    />
  ),
  activity: (id, open) => <SessionActivity sessionId={id} onOpenConversation={open} />,
  transcript: (id, options) => (
    <SessionTranscriptView
      sessionId={id}
      options={options}
      {...(!options?.compact && options?.limit === undefined ? presentation : {})}
      watch={watchDashboardTranscript}
    />
  ),
};

export function ElegantDashboard({
  isSignedInWorkerOrigin = false,
  accountSettings,
  homeHosts,
  hostManagement,
}: ComponentProps<WebTemplateContribution['app']> = {}) {
  const route = useDashboardRoute();
  const sessionId = useStore(sessionsStore, (state) => state.activeId);
  return (
    <DashboardRendererProvider value={renderers}>
      {route.kind === 'settings' ? (
        <ElegantSettings
          homeHosts={homeHosts}
          isSignedInWorkerOrigin={isSignedInWorkerOrigin}
          hostManagement={hostManagement}
          accountSettings={accountSettings}
        />
      ) : (
        <ElegantConversation homeHosts={homeHosts} />
      )}
      <DialogOverlay />
      <RefusedCard />
      <CommandPalette />
      <PluginSurface slot={HOST_SLOTS.overlay} sessionId={sessionId} />
    </DashboardRendererProvider>
  );
}
