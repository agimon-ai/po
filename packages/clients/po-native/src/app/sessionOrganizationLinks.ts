import { t } from '@agimon-ai/po-core/native';
import {
  qualifyHostId,
  splitHostId,
  type OrgChartSelection,
  type sessionsStore,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard/core';

import type { SessionOptionsSheetProps } from '../components/SessionOptionsSheet';

type SessionSummaryEntry = NonNullable<(typeof sessionsStore.state.byId)[string]>['summary'];

/** Where an organization row navigates: the chart on a selection, or a profile's Organization tab. */
export type SessionOrganizationRoute =
  | { name: 'OrgChart'; params: OrgChartSelection }
  | {
      name: 'Page';
      params: { pageId: string; title: string; workspaceId?: string; pageItemId?: string; pageTab?: string };
    };

/**
 * The options sheet's organization rows for an assistant or coordinator: the chart opened on its inspector, its
 * profile's Organization tab when profiled, and a one-line role. Ordinary sessions get none.
 */
export function sessionOrganizationLinks({
  sessionId,
  hostId,
  workspaceId,
  summary,
  push,
}: {
  sessionId: string;
  hostId: string | undefined;
  workspaceId: string | undefined;
  // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
  summary: Pick<SessionSummaryEntry, 'bot' | 'sessionProvenance' | 'profile'>;
  push: (route: SessionOrganizationRoute) => void;
}): Pick<SessionOptionsSheetProps, 'orgChartLink' | 'profileOrganizationLink' | 'assistantRoleSummary'> {
  // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
  const assistant = summary.bot !== undefined;
  const coordinator = summary.sessionProvenance === 'coordinator';
  if (!hostId || !workspaceId || (!assistant && !coordinator)) return {};
  const workspace = workspacesStore.state.byId[workspaceId];
  const place =
    workspace?.kind === 'session'
      ? t('native.app.role.home', 'Home')
      : workspace?.name || t('native.app.role.workspace', 'this workspace');
  const profileName = summary.profile?.name;
  return {
    assistantRoleSummary: {
      title: coordinator
        ? t('native.app.role.coordinatorOf', 'Coordinator of {place}', { place })
        : t('native.app.role.memberOf', 'Assistant in {place}', { place }),
    },
    orgChartLink: {
      label: t('native.orgChart.decisionControls', 'Organization chart & decision controls'),
      onPress: () =>
        push({
          name: 'OrgChart',
          params: {
            host: hostId,
            workspace: splitHostId(workspaceId)?.localId ?? workspaceId,
            session: splitHostId(sessionId)?.localId ?? sessionId,
          },
        }),
    },
    ...(assistant && profileName
      ? {
          profileOrganizationLink: {
            label: t('native.orgChart.profileOrganization', '{profile} · Organization', {
              profile: summary.profile?.displayName || profileName,
            }),
            onPress: () =>
              push({
                name: 'Page',
                params: {
                  pageId: qualifyHostId(hostId, 'profiles'),
                  title: t('native.app.profiles', 'Profiles'),
                  workspaceId,
                  pageItemId: profileName,
                  pageTab: 'organization',
                },
              }),
          },
        }
      : {}),
  };
}
