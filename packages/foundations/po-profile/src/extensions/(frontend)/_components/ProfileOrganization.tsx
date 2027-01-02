import { useT, type ProfileOrganizationView, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { AgentAvatar, Badge, Button, EmptyState, LoadingState, Panel, PanelHeader } from '@agimon-ai/po-web-components';
import { Component, type ReactNode } from 'react';

import type { ProgressProps } from '../../../types/assistantProgress';
import { ProfileProgress } from './ProfileProgress';

class ChartBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function EmbeddedChart({
  renderChart,
  sessionIds,
  profileItem,
}: {
  renderChart: NonNullable<WebPluginSlotProps['renderOrganizationChart']>;
  sessionIds: readonly string[];
  profileItem: string;
}) {
  return renderChart({ sessionIds, profileItem });
}

export interface ProfileOrganizationProps extends Pick<
  WebPluginSlotProps,
  'renderOrganizationChart' | 'organizationAvatarUrls'
> {
  openActionTarget?: ProgressProps['openActionTarget'];
  displayName: string;
  workspaceScoped: boolean;
  state: 'loading' | 'ready' | 'unsupported' | 'error';
  data?: ProfileOrganizationView;
  onRetry: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onCreateAssistant?: () => void;
  /** Profile image shown on each assistant face; falls back to initials. */
  avatarUrl?: string;
  /** Selects a workspace or assistant in the embedded chart; links hide when absent. */
  onOpenOrgChart?: WebPluginSlotProps['openOrgChart'];
}

export interface OrgChartFocus {
  workspace?: string;
  session?: string;
}

function PeerLink({
  label,
  focus,
  onOpenOrgChart,
  children,
}: {
  label: string;
  focus: OrgChartFocus;
  onOpenOrgChart?: (selection?: OrgChartFocus) => void;
  children: ReactNode;
}) {
  if (!onOpenOrgChart || (!focus.workspace && !focus.session)) return <>{children}</>;
  return (
    <button
      type="button"
      aria-label={label}
      className="rounded-sm text-po-blue underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green"
      onClick={() => onOpenOrgChart(focus)}
    >
      {children}
    </button>
  );
}

// po-assistant-terminology: ignore - `bots` is the fenced profile-organization wire field
type AssistantRow = ProfileOrganizationView['workspaces'][number]['bots'][number];

function reportingSummary(
  reporting: AssistantRow['reporting'],
  t: ReturnType<typeof useT>,
): { text: string; tone?: 'yellow' | 'cyan' | 'green' } {
  switch (reporting.status) {
    case 'workspace-coordinator': {
      const target = reporting.sessionName ?? t('profile.org.workspaceCoordinator', 'Workspace coordinator');
      const kind =
        reporting.bot === false
          ? t('profile.org.ordinaryCoordinatorSuffix', '(ordinary session)')
          : t('profile.org.workspaceCoordinatorSuffix', '(workspace coordinator)');
      return { text: `${target} ${kind}` };
    }
    case 'approved': {
      const target = reporting.sessionName ?? reporting.workspaceName ?? reporting.workspaceId ?? '';
      const kind =
        reporting.bot === false ? ` ${t('profile.org.ordinaryCoordinatorSuffix', '(ordinary session)')}` : '';
      return {
        text: t('profile.org.reportsToApproved', '{target}{kind} · Approved', { target, kind }),
        tone: 'cyan',
      };
    }
    case 'implicit-home': {
      const target = reporting.sessionName
        ? `${reporting.sessionName} (${t('profile.org.homeCoordinator', 'Home coordinator')}${
            reporting.bot === false ? `, ${t('profile.org.ordinarySession', 'ordinary session')}` : ''
          })`
        : t('profile.org.home', 'Home');
      return { text: target, tone: 'cyan' };
    }
    case 'suspended':
      return {
        text: t('profile.org.reportingSuspended', 'Reporting suspended (Home has not taken over)'),
        tone: 'yellow',
      };
    case 'sandboxed':
      return {
        text: t('profile.org.sandboxed', 'Sandboxed (repository reporting does not apply)'),
      };
    case 'unavailable':
      return {
        text: t('profile.org.upstreamUnavailable', 'Upstream workspace unavailable'),
        tone: 'yellow',
      };
    case 'none':
      return { text: t('profile.org.topLevel', 'Top-level Home seat') };
  }
}

export function ProfileOrganization({
  displayName,
  workspaceScoped,
  state,
  data,
  onRetry,
  onOpenSession,
  onOpenWorkspace,
  onCreateAssistant,
  avatarUrl,
  renderOrganizationChart,
  organizationAvatarUrls,
  openActionTarget,
  onOpenOrgChart: selectChart,
}: ProfileOrganizationProps) {
  const t = useT();

  if (state === 'loading') {
    return <LoadingState size="panel" label={t('profile.org.loading', 'Loading assistant organization…')} />;
  }

  if (state === 'unsupported') {
    return (
      <Panel className="p-4">
        <EmptyState
          title={t('profile.org.unsupportedTitle', 'Organization view is not available on this host')}
          description={t(
            'profile.org.unsupportedDescription',
            'This host does not expose local assistant organization data.',
          )}
        />
      </Panel>
    );
  }

  if (state === 'error' || !data) {
    return (
      <Panel className="p-4">
        <EmptyState
          tone="error"
          title={t('profile.org.errorTitle', 'Could not load organization data')}
          description={t('profile.org.errorDescription', 'Try again to read current assistant sessions on this host.')}
          action={{ label: t('profile.ui.tryAgain', 'Try again'), onAction: onRetry }}
        />
      </Panel>
    );
  }

  const profileItem = data.profile.name;
  const onOpenOrgChart = selectChart ? (focus?: OrgChartFocus) => selectChart({ ...focus, profileItem }) : undefined;
  const sessionIds = data.workspaces.flatMap((workspace) => workspace.bots.map((assistant) => assistant.sessionId));
  const totalAssistants = sessionIds.length;
  const partialNotice =
    data.coverage === 'partial' && data.unattributedBots > 0 ? (
      <Panel role="status" className="border-po-edge-yellow bg-po-tint-yellow px-4 py-3 text-sm text-po-text">
        {data.unattributedBots === 1
          ? t(
              'profile.org.partialCoverageOne',
              '1 assistant on this host has no recorded profile binding yet and is not shown here.',
            )
          : t(
              'profile.org.partialCoverageMany',
              '{count} assistants on this host have no recorded profile binding yet and are not shown here.',
              { count: data.unattributedBots },
            )}
      </Panel>
    ) : null;

  return (
    <div className="flex flex-col gap-3">
      {totalAssistants > 0 && renderOrganizationChart ? (
        <ChartBoundary key={profileItem}>
          <EmbeddedChart renderChart={renderOrganizationChart} sessionIds={sessionIds} profileItem={profileItem} />
        </ChartBoundary>
      ) : null}
      {workspaceScoped ? (
        <Panel className="px-4 py-2.5 text-sm text-po-dim">
          {t('profile.org.workspaceScopeNotice', 'Showing assistant sessions in this workspace only.')}
        </Panel>
      ) : null}

      {partialNotice}

      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <h3 className="text-sm font-semibold text-po-hi">
          {t('profile.org.heading', 'Assistant sessions using {name} ({count})', {
            name: displayName,
            count: totalAssistants,
          })}
        </h3>
        {onCreateAssistant ? (
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-9" onClick={onCreateAssistant}>
            {t('profile.org.createBot', 'Create assistant')}
          </Button>
        ) : null}
      </div>

      {totalAssistants === 0 ? (
        <Panel className="p-4">
          <EmptyState
            title={
              data.coverage === 'partial'
                ? t('profile.org.noMatchedBotsTitle', 'No matched assistant sessions shown')
                : t('profile.org.emptyTitle', 'No assistant sessions use this profile yet')
            }
            description={
              data.coverage === 'partial'
                ? t(
                    'profile.org.noMatchedBotsDescription',
                    'Coverage is incomplete because at least one assistant on this host lacks a recorded profile binding.',
                  )
                : t(
                    'profile.org.emptyDescription',
                    'Create an assistant session to give {name} a persistent role in a workspace.',
                    { name: displayName },
                  )
            }
            action={
              onCreateAssistant
                ? { label: t('profile.org.createBot', 'Create assistant'), onAction: onCreateAssistant }
                : undefined
            }
          />
        </Panel>
      ) : (
        data.workspaces.map((workspace) => (
          <Panel key={workspace.workspaceId} className="overflow-hidden">
            <PanelHeader className="justify-between border-b border-po-border-soft px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-po-dim">
                  {workspace.workspaceName ?? workspace.workspaceId}
                </span>
                <span className="text-xs text-po-faint">
                  {workspace.bots.length === 1
                    ? t('profile.org.oneBot', '1 assistant')
                    : t('profile.org.manyBots', '{count} assistants', { count: workspace.bots.length })}
                </span>
                {!workspace.available ? (
                  <Badge tone="yellow">{t('profile.org.workspaceUnavailable', 'Unavailable')}</Badge>
                ) : null}
              </div>
              {onOpenWorkspace && workspace.kind !== 'session' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11 sm:min-h-8"
                  onClick={() => onOpenWorkspace(workspace.workspaceId)}
                >
                  {t('profile.org.openWorkspace', 'Open workspace')}
                </Button>
              ) : null}
            </PanelHeader>

            <div className="divide-y divide-po-border-soft">
              {workspace.bots.map((assistant) => {
                const upstream = reportingSummary(assistant.reporting, t);
                return (
                  <div key={assistant.sessionId} className="flex flex-col gap-2.5 p-4">
                    {assistant.progress ? (
                      <ProfileProgress
                        name={assistant.name}
                        role={displayName}
                        progress={assistant.progress}
                        openActionTarget={openActionTarget}
                      />
                    ) : null}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        <AgentAvatar
                          name={assistant.name}
                          seed={assistant.sessionId}
                          image={organizationAvatarUrls?.[assistant.sessionId] ?? avatarUrl}
                          size="lg"
                          assistant
                          coordinator={assistant.coordinator}
                          dormant={assistant.state === 'dormant'}
                        />
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="break-words text-sm font-semibold text-po-hi">{assistant.name}</span>
                            {assistant.coordinator ? (
                              <Badge tone="green">{t('profile.org.coordinatorBot', 'Coordinator assistant')}</Badge>
                            ) : (
                              // po-assistant-terminology: ignore - i18n key id stays stable
                              <Badge>{t('profile.org.bot', 'Assistant')}</Badge>
                            )}
                            <Badge tone={assistant.state === 'live' ? 'cyan' : 'yellow'}>
                              {assistant.state === 'live'
                                ? t('profile.org.live', 'Live')
                                : t('profile.org.dormant', 'Dormant')}
                            </Badge>
                          </div>
                          <span className="break-words text-xs text-po-dim">
                            {workspace.workspaceName ?? workspace.workspaceId}
                          </span>
                        </div>
                      </div>
                      {onOpenOrgChart || onOpenSession ? (
                        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                          {onOpenOrgChart ? (
                            <Button
                              variant="outline"
                              size="sm"
                              className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                              onClick={() =>
                                onOpenOrgChart({ workspace: workspace.workspaceId, session: assistant.sessionId })
                              }
                            >
                              {t('profile.org.decisionControls', 'Decision controls')}
                            </Button>
                          ) : null}
                          {onOpenSession ? (
                            <Button
                              variant={assistant.coordinator ? 'primary' : 'outline'}
                              size="sm"
                              className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                              onClick={() => onOpenSession(assistant.sessionId)}
                            >
                              {t('profile.org.openBotSession', 'Open assistant session')}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-1 text-xs text-po-dim">
                      <div>
                        <span className="font-medium text-po-text">{t('profile.org.reportsTo', 'Reports to:')} </span>
                        <span className={upstream.tone === 'yellow' ? 'text-po-yellow' : 'text-po-text'}>
                          <PeerLink
                            label={t('profile.org.openPeerInOrgChart', 'Show {name} in the organization chart', {
                              name: upstream.text,
                            })}
                            focus={{
                              workspace: assistant.reporting.workspaceId,
                              session: assistant.reporting.sessionId,
                            }}
                            onOpenOrgChart={upstream.tone === 'yellow' ? undefined : onOpenOrgChart}
                          >
                            {upstream.text}
                          </PeerLink>
                        </span>
                      </div>

                      {assistant.coordinates.length > 0 ? (
                        <div>
                          <span className="font-medium text-po-text">
                            {t('profile.org.coordinates', 'Coordinates:')}{' '}
                          </span>
                          <span>
                            {assistant.coordinates.map((entry, index) => {
                              const name = entry.sessionName ?? entry.workspaceName ?? entry.workspaceId;
                              return (
                                <span key={entry.sessionId ?? entry.workspaceId}>
                                  {index > 0 ? ', ' : null}
                                  <PeerLink
                                    label={t(
                                      'profile.org.openPeerInOrgChart',
                                      'Show {name} in the organization chart',
                                      { name },
                                    )}
                                    focus={{ workspace: entry.workspaceId, session: entry.sessionId }}
                                    onOpenOrgChart={onOpenOrgChart}
                                  >
                                    {name}
                                  </PeerLink>
                                </span>
                              );
                            })}
                          </span>
                        </div>
                      ) : null}

                      <p className="text-po-faint">
                        {t(
                          'profile.org.peersHint',
                          'Open the assistant session to inspect its Brain peers and active capabilities.',
                        )}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </Panel>
        ))
      )}
    </div>
  );
}
