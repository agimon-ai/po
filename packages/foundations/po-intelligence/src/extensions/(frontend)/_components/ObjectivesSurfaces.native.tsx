import { useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Button,
  EmptyState,
  fontOf,
  InfoStrip,
  ListRow,
  LoadingState,
  Panel,
  SectionLabel,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import type {
  ObjectivesList,
  PageDecision,
  PagePosition,
  PageReportRow,
  PageReportSummary,
} from '../../../types/objectivesPage';
import type {} from '../../../types/unistyles.native';
import {
  answerNote,
  type Answer,
  type AnswerState,
  type BlockedLine,
  decisionDetail,
  decisionFacts,
  decisionTitle,
  type LoadProblem,
  makerName,
  type ObjectivesClient,
  parseItem,
  problemText,
  shownTime,
  targetMove,
  viewItem,
  listSections,
  reportLine,
  reportPeriod,
  authorName,
} from '../_lib/objectivesModel';
import {
  inWorkspace,
  mayAnswer,
  useAssistantPage,
  useDecision,
  useObjectivesList,
  useReport,
} from '../_lib/useObjectives';
import { useObjectivesClient } from '../_lib/useObjectivesClient.native';
import { Corrections } from './Corrections.native';

const PAGE = 'objectives';

function Problem({ problem, size, onRetry }: { problem: LoadProblem; size: 'compact' | 'page'; onRetry: () => void }) {
  const t = useT();
  const { title, detail } = problemText(t, problem);
  const retry = problem === 'failed' || problem === 'offline';
  return (
    <EmptyState
      size={size}
      surface={size === 'compact' ? 'plain' : 'card'}
      tone={problem === 'failed' ? 'error' : 'neutral'}
      title={title}
      description={detail}
      {...(retry ? { action: { label: t('intelligence.objectives.retry', 'Try again'), onAction: onRetry } } : {})}
    />
  );
}

/** Who is blocked, on what, and the way to the session that raised it. The tile keeps it short. */
function BlockedCard({
  blocked,
  badge,
  detailed,
  primary,
  onOpenSession,
}: {
  blocked: BlockedLine;
  badge: ReactNode;
  detailed: boolean;
  primary: boolean;
  onOpenSession?: (sessionId: string) => void;
}) {
  const t = useT();
  const { name, action, time, impact, facts, sessionId } = blocked;
  const body = (
    <View style={styles.blocked}>
      <View style={styles.blockedHead}>
        <AgentAvatar name={name} size={detailed ? 'lg' : 'md'} assistant />
        <View style={styles.heading}>
          <Text style={styles.name}>{name}</Text>
          <Text style={styles.detail}>{keepMeridiemTogether(time)}</Text>
        </View>
        {badge}
      </View>
      <Text style={detailed ? styles.name : styles.value} {...(detailed ? {} : { numberOfLines: 2 })}>
        {action}
      </Text>
      {detailed
        ? facts.map(({ id, label, value }) => (
            <View key={id} style={styles.blockedFact}>
              <Text style={styles.name}>{label}</Text>
              <Text style={styles.value}>{value}</Text>
            </View>
          ))
        : null}
      {!detailed && impact ? (
        <Text style={styles.detail} numberOfLines={2}>
          {impact}
        </Text>
      ) : null}
      {sessionId !== undefined && onOpenSession ? (
        <Button
          variant={primary ? 'primary' : 'outline'}
          accessibilityLabel={t('intelligence.objectives.blocked.openSessionFor', 'Open session for {name}', { name })}
          onPress={() => onOpenSession(sessionId)}
        >
          {t('intelligence.objectives.blocked.openSession', 'Open session')}
        </Button>
      ) : null}
    </View>
  );
  return detailed ? <Panel>{body}</Panel> : body;
}

/** Decisions first, then who is blocked, then the pages assistants made. Po says nothing about what a page holds. */
export function ObjectivesRows({
  list,
  detailed = false,
  onOpen,
  onOpenSession,
}: {
  list: ObjectivesList;
  /** The page has room for everything a blocked assistant said. */
  detailed?: boolean;
  onOpen?: (item: string) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const sections = listSections(t, list, locale);
  if (sections.length === 0)
    return (
      <EmptyState
        size="compact"
        surface="plain"
        title={t('intelligence.objectives.empty', 'No pages yet')}
        description={t(
          'intelligence.objectives.empty.detail',
          'Ask an assistant to show you what matters. It decides how to present it.',
        )}
      />
    );
  return (
    <View style={styles.sections}>
      {sections.map(({ key, heading, lines }) => (
        <View key={key} style={detailed && key === 'blocked' ? styles.blockedCards : undefined}>
          {sections.length > 1 ? <SectionLabel style={styles.section}>{heading}</SectionLabel> : null}
          {lines.map(({ key: line, title, detail, badge, item, blocked }) =>
            blocked ? (
              <BlockedCard
                key={line}
                blocked={blocked}
                badge={badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null}
                detailed={detailed}
                primary={detailed && lines.length === 1}
                {...(onOpenSession ? { onOpenSession } : {})}
              />
            ) : (
              <ListRow
                key={line}
                title={title}
                description={detail}
                {...(badge ? { trailing: <Badge tone={badge.tone}>{badge.text}</Badge> } : {})}
                {...(onOpen && item !== undefined ? { disclosure: true, onPress: () => onOpen(item) } : {})}
              />
            ),
          )}
        </View>
      ))}
    </View>
  );
}

/** One saved report. Its numbers are those of that period and do not follow what happened later. */
export function ReportScreen({
  report,
  rows,
  positions,
}: {
  report: PageReportSummary;
  rows: readonly PageReportRow[];
  positions: readonly PagePosition[];
}) {
  const t = useT();
  const locale = useLocale();
  return (
    <View style={styles.screen}>
      <Header
        title={t('intelligence.objectives.report.title', 'Report from {title}', {
          title: authorName(t, positions, report.positionId),
        })}
        detail={reportPeriod(report, locale)}
      />
      <ScrollView style={styles.scroll}>
        <Panel>
          {rows.map((row) => {
            const { title, numbers, badge } = reportLine(t, positions, row, locale);
            return (
              <View key={row.positionId} style={styles.reportRow}>
                <View style={styles.heading}>
                  <Text style={styles.name}>{title}</Text>
                  {numbers.map((number) => (
                    <Text key={number} style={styles.detail}>
                      {number}
                    </Text>
                  ))}
                </View>
                <Badge tone={badge.tone}>{badge.text}</Badge>
              </View>
            );
          })}
        </Panel>
      </ScrollView>
    </View>
  );
}

function List({
  client,
  workspaceId,
  size,
  onOpen,
  onOpenSession,
}: {
  client: ObjectivesClient | undefined;
  workspaceId: string | undefined;
  size: 'compact' | 'page';
  onOpen?: (item: string) => void;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useT();
  const { loaded, retry } = useObjectivesList(client);
  if (loaded.state === 'loading')
    return <LoadingState size={size} label={t('intelligence.objectives.loading', 'Loading objectives')} />;
  if (loaded.state === 'problem') return <Problem size={size} problem={loaded.problem} onRetry={retry} />;
  return (
    <ObjectivesRows
      list={inWorkspace(loaded.data, workspaceId)}
      detailed={size === 'page'}
      {...(onOpen ? { onOpen } : {})}
      {...(onOpenSession ? { onOpenSession } : {})}
    />
  );
}

export function ObjectivesTile({ dashboardApi, openPage, openSession }: WebPluginSlotProps) {
  const client = useObjectivesClient(dashboardApi?.request);
  return (
    <List
      client={client}
      workspaceId={dashboardApi?.workspaceId}
      size="compact"
      onOpenSession={openSession && ((sessionId) => openSession(sessionId))}
      {...(openPage ? { onOpen: (item: string) => openPage(PAGE, item) } : {})}
    />
  );
}

const keepMeridiemTogether = (text: string): string => text.replace(/(\d) +(AM|PM)\b/giu, '$1\u00a0$2');

const Header = ({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) => (
  <View style={styles.header}>
    <View style={styles.heading}>
      <Text accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      {detail === undefined ? null : <Text style={styles.detail}>{keepMeridiemTogether(detail)}</Text>}
    </View>
    {action}
  </View>
);

function AssistantPage({
  client,
  positionId,
  viewId,
  renderStoryPreview,
}: {
  client: ObjectivesClient | undefined;
  positionId: string;
  viewId: string;
  renderStoryPreview: WebPluginSlotProps['renderStoryPreview'];
}) {
  const t = useT();
  const locale = useLocale();
  const theme = useUnistyles().theme.scheme;
  // The shell draws untrusted HTML in a locked frame of its own, so it gets the page without Po's outer frame.
  const { loaded, retry, refresh } = useAssistantPage(client, { positionId, viewId, theme, frame: 'host' });
  if (loaded.state === 'loading')
    return <LoadingState size="page" label={t('intelligence.objectives.loading.page', 'Loading the page')} />;
  if (loaded.state === 'problem') return <Problem size="page" problem={loaded.problem} onRetry={retry} />;
  const { title, tenure, createdAt, document, positions } = loaded.data;
  return (
    <View style={styles.screen}>
      <Header
        title={title}
        detail={t('intelligence.objectives.madeBy', 'Made by {name} · {time}', {
          name: makerName(t, positions, { positionId, tenure }),
          time: shownTime(t, createdAt, locale),
        })}
        action={
          loaded.data.version === undefined ? null : (
            <Corrections client={client} page={loaded.data} refresh={refresh} />
          )
        }
      />
      <View style={styles.page}>
        {renderStoryPreview?.({ key: viewItem(positionId, viewId), html: document, title }) ?? (
          <EmptyState
            size="page"
            title={t('intelligence.objectives.cannotShow', 'This app cannot show assistant pages')}
            description={t(
              'intelligence.objectives.cannotShow.detail',
              'Update the app, or open the page on your computer.',
            )}
          />
        )}
      </View>
    </View>
  );
}

export function DecisionScreen({
  decision,
  positions,
  state,
  unsent,
  onAnswer,
  onCheck,
}: {
  decision: PageDecision;
  positions: readonly PagePosition[];
  state: AnswerState;
  unsent?: Answer | undefined;
  onAnswer: (answer: Answer) => void;
  onCheck: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const move = targetMove(t, decision, locale);
  const locked = state === 'sending' || state === 'checking';
  const again = t('intelligence.objectives.retry', 'Try again');
  const facts = [
    ...(move
      ? [
          { id: 'now', label: t('intelligence.objectives.now', 'Now'), value: move.now },
          { id: 'next', label: t('intelligence.objectives.ifApproved', 'If you approve'), value: move.next },
        ]
      : []),
    ...decisionFacts(t, positions, decision, locale),
  ];
  return (
    <View style={styles.screen}>
      <Header title={decisionTitle(t, positions, decision)} detail={decisionDetail(t, positions, decision, locale)} />
      <ScrollView style={styles.scroll}>
        <Panel>
          {facts.map(({ id, label, value }) => (
            <View key={id} style={styles.fact}>
              <Text style={styles.detail}>{label}</Text>
              <Text style={styles.value}>{value}</Text>
            </View>
          ))}
        </Panel>
      </ScrollView>
      <View style={styles.actions}>
        {mayAnswer(state) ? (
          <View style={styles.buttons}>
            <Button
              variant="primary"
              loading={state === 'sending'}
              disabled={locked}
              onPress={() => onAnswer('approve')}
            >
              {unsent === 'approve' ? again : t('intelligence.objectives.approve', 'Approve')}
            </Button>
            <Button variant="outline" disabled={locked} onPress={() => onAnswer('decline')}>
              {unsent === 'decline' ? again : t('intelligence.objectives.decline', 'Decline')}
            </Button>
          </View>
        ) : null}
        {state === 'open' ? (
          <Text style={styles.detail}>{answerNote(t, state)}</Text>
        ) : (
          <InfoStrip
            message={answerNote(t, state, move?.next)}
            {...(state === 'unknown'
              ? { actionLabel: t('intelligence.objectives.check', 'Check now'), onAction: onCheck }
              : {})}
          />
        )}
      </View>
    </View>
  );
}

function Decision({ client, decisionId }: { client: ObjectivesClient | undefined; decisionId: string }) {
  const t = useT();
  const { loaded, retry, state, unsent, answer, check } = useDecision(client, decisionId);
  if (loaded.state === 'loading')
    return <LoadingState size="page" label={t('intelligence.objectives.loading.decision', 'Loading the decision')} />;
  if (loaded.state === 'problem') return <Problem size="page" problem={loaded.problem} onRetry={retry} />;
  return (
    <DecisionScreen
      decision={loaded.data.decision}
      positions={loaded.data.positions}
      state={state}
      unsent={unsent}
      onAnswer={answer}
      onCheck={check}
    />
  );
}

function Report({
  client,
  positionId,
  start,
}: {
  client: ObjectivesClient | undefined;
  positionId: string;
  start: string;
}) {
  const t = useT();
  const { loaded, retry } = useReport(client, positionId, start);
  if (loaded.state === 'loading')
    return <LoadingState size="page" label={t('intelligence.objectives.loading.report', 'Loading the report')} />;
  if (loaded.state === 'problem') return <Problem size="page" problem={loaded.problem} onRetry={retry} />;
  return <ReportScreen report={loaded.data.report} rows={loaded.data.rows} positions={loaded.data.positions} />;
}

export function ObjectivesPage({
  dashboardApi,
  pageItemId,
  openPage,
  openSession,
  renderStoryPreview,
}: WebPluginSlotProps) {
  const client = useObjectivesClient(dashboardApi?.request);
  const item = parseItem(pageItemId);
  if (item?.kind === 'decision') return <Decision key={item.decisionId} client={client} decisionId={item.decisionId} />;
  if (item?.kind === 'report') return <Report client={client} positionId={item.positionId} start={item.start} />;
  if (item?.kind === 'view')
    return (
      <AssistantPage
        client={client}
        positionId={item.positionId}
        viewId={item.viewId}
        renderStoryPreview={renderStoryPreview}
      />
    );
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.list}>
      <List
        client={client}
        workspaceId={dashboardApi?.workspaceId}
        size="page"
        onOpenSession={openSession && ((sessionId) => openSession(sessionId))}
        {...(openPage ? { onOpen: (next: string) => openPage(PAGE, next) } : {})}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 12,
  },
  heading: { flex: 1, gap: 2 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    color: theme.colors.hi,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  name: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  blocked: { gap: 10, paddingHorizontal: 16, paddingVertical: 12 },
  blockedHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  blockedFact: { gap: 2, paddingTop: 10, borderTopWidth: 1, borderTopColor: theme.colors['border-soft'] },
  blockedCards: { gap: 12 },
  sections: { gap: 16 },
  section: { paddingHorizontal: 16, paddingBottom: 2 },
  reportRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  page: { flex: 1 },
  list: { padding: 16 },
  scroll: { flex: 1, paddingHorizontal: 16 },
  fact: { paddingHorizontal: 16, paddingVertical: 10, gap: 2 },
  actions: { padding: 16, gap: 10 },
  buttons: { flexDirection: 'row', gap: 12 },
}));
