import { useT, type ProfileOrganizationView } from '@agimon-ai/po-core/native';
import { AgentAvatar, Badge, Button, EmptyState, Panel, PanelHeader } from '@agimon-ai/po-native-components';
import { Fragment } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ProgressProps } from '../../../types/assistantProgress';
import type {} from '../../../types/unistyles.native';
import { ProfileProgress } from './ProfileProgress.native';

export interface ProfileOrganizationProps {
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
  openActionTarget?: ProgressProps['openActionTarget'];
  /** Opens the host organization chart, optionally focused on one assistant; links hide when absent. */
  onOpenOrgChart?: (selection?: OrgChartFocus) => void;
}

export interface OrgChartFocus {
  workspace?: string;
  session?: string;
}

// po-assistant-terminology: ignore - `bots` is the fenced profile-organization wire field
type AssistantRow = ProfileOrganizationView['workspaces'][number]['bots'][number];

function reportingText(reporting: AssistantRow['reporting'], t: ReturnType<typeof useT>): string {
  switch (reporting.status) {
    case 'workspace-coordinator': {
      const target = reporting.sessionName ?? t('profile.org.workspaceCoordinator', 'Workspace coordinator');
      const kind =
        reporting.bot === false
          ? t('profile.org.ordinaryCoordinatorSuffix', '(ordinary session)')
          : t('profile.org.workspaceCoordinatorSuffix', '(workspace coordinator)');
      return `${target} ${kind}`;
    }
    case 'approved': {
      const target = reporting.sessionName ?? reporting.workspaceName ?? reporting.workspaceId ?? '';
      const kind =
        reporting.bot === false ? ` ${t('profile.org.ordinaryCoordinatorSuffix', '(ordinary session)')}` : '';
      return t('profile.org.reportsToApproved', '{target}{kind} · Approved', { target, kind });
    }
    case 'implicit-home':
      return reporting.sessionName
        ? `${reporting.sessionName} (${t('profile.org.homeCoordinator', 'Home coordinator')}${
            reporting.bot === false ? `, ${t('profile.org.ordinarySession', 'ordinary session')}` : ''
          })`
        : t('profile.org.home', 'Home');
    case 'suspended':
      return t('profile.org.reportingSuspended', 'Reporting suspended (Home has not taken over)');
    case 'sandboxed':
      return t('profile.org.sandboxed', 'Sandboxed (repository reporting does not apply)');
    case 'unavailable':
      return t('profile.org.upstreamUnavailable', 'Upstream workspace unavailable');
    case 'none':
      return t('profile.org.topLevel', 'Top-level Home seat');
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
  openActionTarget,
  onOpenOrgChart,
}: ProfileOrganizationProps) {
  const t = useT();
  const peerLink = (key: string, name: string, focus: OrgChartFocus, enabled: boolean) =>
    onOpenOrgChart && enabled && (focus.workspace || focus.session) ? (
      <Text
        key={key}
        accessibilityRole="link"
        accessibilityLabel={t('profile.org.openPeerInOrgChart', 'Show {name} in the organization chart', { name })}
        style={styles.link}
        onPress={() => onOpenOrgChart(focus)}
      >
        {name}
      </Text>
    ) : (
      <Fragment key={key}>{name}</Fragment>
    );

  if (state === 'loading') {
    return (
      <Panel style={styles.notice}>
        <Text style={styles.dim}>{t('profile.org.loading', 'Loading assistant organization…')}</Text>
      </Panel>
    );
  }

  if (state === 'unsupported') {
    return (
      <Panel style={styles.notice}>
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
      <Panel style={styles.notice}>
        <EmptyState
          tone="error"
          title={t('profile.org.errorTitle', 'Could not load organization data')}
          description={t('profile.org.errorDescription', 'Try again to read current assistant sessions on this host.')}
        />
        <Button variant="outline" size="lg" onPress={onRetry}>
          {t('profile.ui.tryAgain', 'Try again')}
        </Button>
      </Panel>
    );
  }

  const totalAssistants = data.workspaces.reduce((sum, ws) => sum + ws.bots.length, 0);

  return (
    <View style={styles.stack}>
      {workspaceScoped ? (
        <Panel style={styles.notice}>
          <Text style={styles.dim}>
            {t('profile.org.workspaceScopeNotice', 'Showing assistant sessions in this workspace only.')}
          </Text>
        </Panel>
      ) : null}

      {data.coverage === 'partial' && data.unattributedBots > 0 ? (
        <Panel style={styles.warnNotice}>
          <Text style={styles.warnText}>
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
          </Text>
        </Panel>
      ) : null}

      <Text style={styles.heading}>
        {t('profile.org.heading', 'Assistant sessions using {name} ({count})', {
          name: displayName,
          count: totalAssistants,
        })}
      </Text>
      {onOpenOrgChart && totalAssistants > 0 ? (
        <Button variant="outline" size="lg" onPress={() => onOpenOrgChart()}>
          {t('profile.org.openOrgChart', 'Open organization chart')}
        </Button>
      ) : null}

      {totalAssistants === 0 ? (
        <Panel style={styles.notice}>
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
          />
          {onCreateAssistant ? (
            <Button variant="outline" size="lg" onPress={onCreateAssistant}>
              {t('profile.org.createBotWith', 'Create assistant with {name}', { name: displayName })}
            </Button>
          ) : null}
          {onOpenOrgChart ? (
            <Button variant="outline" size="lg" onPress={() => onOpenOrgChart()}>
              {t('profile.org.seeOrgChart', 'See organization chart')}
            </Button>
          ) : null}
        </Panel>
      ) : (
        <>
          {data.workspaces.map((workspace) => (
            <Panel key={workspace.workspaceId}>
              <PanelHeader style={styles.wsHeader}>
                <View style={styles.wsHeaderLeft}>
                  <Text style={styles.wsTitle}>{workspace.workspaceName ?? workspace.workspaceId}</Text>
                  <Text style={styles.dim}>
                    {workspace.bots.length === 1
                      ? t('profile.org.oneBot', '1 assistant')
                      : t('profile.org.manyBots', '{count} assistants', { count: workspace.bots.length })}
                  </Text>
                </View>
                {onOpenWorkspace && workspace.kind !== 'session' ? (
                  <Button variant="ghost" size="md" onPress={() => onOpenWorkspace(workspace.workspaceId)}>
                    {t('profile.org.openWorkspace', 'Open workspace')}
                  </Button>
                ) : null}
              </PanelHeader>

              <View style={styles.assistantList}>
                {workspace.bots.map((assistant) => (
                  <View key={assistant.sessionId} style={styles.assistantCard}>
                    {assistant.progress ? (
                      <ProfileProgress
                        name={assistant.name}
                        role={displayName}
                        progress={assistant.progress}
                        openActionTarget={openActionTarget}
                      />
                    ) : null}
                    <View style={styles.identity}>
                      <AgentAvatar
                        name={assistant.name}
                        seed={assistant.sessionId}
                        image={avatarUrl}
                        size="lg"
                        assistant
                        coordinator={assistant.coordinator}
                        dormant={assistant.state === 'dormant'}
                      />
                      <View style={styles.identityText}>
                        <Text style={styles.assistantTitle}>{assistant.name}</Text>
                        <Text style={styles.dim}>{workspace.workspaceName ?? workspace.workspaceId}</Text>
                      </View>
                    </View>
                    <View style={styles.badgeRow}>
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
                    </View>
                    <Text style={styles.meta}>
                      {t('profile.org.reportsTo', 'Reports to:')}{' '}
                      {peerLink(
                        'reports-to',
                        reportingText(assistant.reporting, t),
                        { workspace: assistant.reporting.workspaceId, session: assistant.reporting.sessionId },
                        assistant.reporting.status !== 'suspended' && assistant.reporting.status !== 'unavailable',
                      )}
                    </Text>
                    {assistant.coordinates.length > 0 ? (
                      <Text style={styles.meta}>
                        {t('profile.org.coordinates', 'Coordinates:')}{' '}
                        {assistant.coordinates.map((entry, index) => (
                          <Fragment key={entry.sessionId ?? entry.workspaceId}>
                            {index > 0 ? ', ' : null}
                            {peerLink(
                              'peer',
                              entry.sessionName ?? entry.workspaceName ?? entry.workspaceId,
                              { workspace: entry.workspaceId, session: entry.sessionId },
                              true,
                            )}
                          </Fragment>
                        ))}
                      </Text>
                    ) : null}
                    <Text style={styles.hint}>
                      {t(
                        'profile.org.peersHint',
                        'Open the assistant session to inspect its Brain peers and active capabilities.',
                      )}
                    </Text>
                    {onOpenOrgChart ? (
                      <Button
                        variant="outline"
                        size="lg"
                        onPress={() =>
                          onOpenOrgChart({ workspace: workspace.workspaceId, session: assistant.sessionId })
                        }
                      >
                        {t('profile.org.decisionControls', 'Decision controls')}
                      </Button>
                    ) : null}
                    {onOpenSession ? (
                      <Button
                        variant={assistant.coordinator ? 'primary' : 'outline'}
                        size="lg"
                        onPress={() => onOpenSession(assistant.sessionId)}
                      >
                        {t('profile.org.openBotSession', 'Open assistant session')}
                      </Button>
                    ) : null}
                  </View>
                ))}
              </View>
            </Panel>
          ))}
          {onCreateAssistant ? (
            <Button variant="outline" size="lg" onPress={onCreateAssistant}>
              {t('profile.org.createBotWith', 'Create assistant with {name}', { name: displayName })}
            </Button>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(3.5) },
  notice: { padding: theme.spacing(4), gap: theme.spacing(2.5) },
  warnNotice: {
    padding: theme.spacing(4),
    borderColor: theme.colors.yellow,
  },
  warnText: { color: theme.colors.text, fontSize: theme.fontSize.sm },
  heading: { color: theme.colors.hi, fontSize: theme.fontSize.base, fontWeight: '600' },
  dim: { color: theme.colors.dim, fontSize: theme.fontSize.sm },
  wsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  wsHeaderLeft: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2.5), flex: 1 },
  wsTitle: {
    color: theme.colors.dim,
    fontSize: theme.fontSize.xs,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  assistantList: { padding: theme.spacing(4), gap: theme.spacing(3.5) },
  assistantCard: {
    gap: theme.spacing(1.5),
    padding: theme.spacing(3.5),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  identity: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  identityText: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  link: { color: theme.colors.blue, textDecorationLine: 'underline' },
  assistantTitle: { color: theme.colors.hi, fontSize: theme.fontSize.base, fontWeight: '700' },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1.5), marginVertical: 2 },
  meta: { color: theme.colors.text, fontSize: theme.fontSize.sm },
  hint: { color: theme.colors.dim, fontSize: theme.fontSize.xs, marginBottom: theme.spacing(1.5) },
}));
