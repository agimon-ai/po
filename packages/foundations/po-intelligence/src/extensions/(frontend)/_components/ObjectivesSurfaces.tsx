import { useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Badge,
  Button,
  EmptyState,
  LoadingState,
  Panel,
  PanelBody,
  PanelHeader,
  SectionLabel,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type {
  ObjectivesList,
  PageDecision,
  PagePosition,
  PageReportRow,
  PageReportSummary,
} from '../../../types/objectivesPage';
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
import { useObjectivesClient } from '../_lib/useObjectivesClient';
import { Corrections } from './Corrections';

const PAGE = 'objectives';

function Problem({ problem, size, onRetry }: { problem: LoadProblem; size: 'compact' | 'panel'; onRetry: () => void }) {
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

const RowText = ({ title, detail }: { title: string; detail: string }) => (
  <span className="grid min-w-0 flex-1">
    <span className="truncate text-base font-semibold text-po-hi">{title}</span>
    <span className="truncate text-sm font-normal text-po-dim">{detail}</span>
  </span>
);

const Row = ({
  title,
  detail,
  badge,
  onOpen,
}: {
  title: string;
  detail: string;
  badge?: ReactNode;
  onOpen?: () => void;
}) => (
  <li>
    {onOpen ? (
      <Button variant="ghost" className="h-auto w-full justify-start gap-3 px-2 py-2 text-left" onClick={onOpen}>
        <RowText title={title} detail={detail} />
        {badge}
      </Button>
    ) : (
      <div className="flex items-center gap-3 px-2 py-2">
        <RowText title={title} detail={detail} />
        {badge}
      </div>
    )}
  </li>
);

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
  return (
    <li className={detailed ? 'grid gap-3 rounded-lg border border-po-border bg-po-panel p-4' : 'grid gap-2 px-2 py-2'}>
      <div className="flex items-center gap-3">
        <AgentAvatar name={name} size={detailed ? 'lg' : 'md'} assistant />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-base font-semibold text-po-hi [overflow-wrap:anywhere]">{name}</span>
          {badge}
        </span>
        <span className="shrink-0 text-sm text-po-dim">{time}</span>
      </div>
      <p
        className={
          detailed
            ? 'text-lg font-semibold text-po-hi [overflow-wrap:anywhere]'
            : 'line-clamp-2 text-base text-po-text [overflow-wrap:anywhere]'
        }
      >
        {action}
      </p>
      {detailed && facts.length > 0 ? (
        <dl className="divide-y divide-po-border-soft border-y border-po-border-soft">
          {facts.map(({ id, label, value }) => (
            <div key={id} className="grid gap-x-4 gap-y-0.5 py-2.5 sm:grid-cols-[10rem_1fr]">
              <dt className="text-base font-semibold text-po-hi">{label}</dt>
              <dd className="whitespace-pre-wrap text-base text-po-text [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {!detailed && impact ? (
        <p className="line-clamp-2 text-sm text-po-dim [overflow-wrap:anywhere]">{impact}</p>
      ) : null}
      {sessionId !== undefined && onOpenSession ? (
        <Button
          variant={primary ? 'primary' : 'outline'}
          size={detailed ? 'md' : 'sm'}
          className="justify-self-start"
          aria-label={t('intelligence.objectives.blocked.openSessionFor', 'Open session for {name}', { name })}
          onClick={() => onOpenSession(sessionId)}
        >
          {t('intelligence.objectives.blocked.openSession', 'Open session')}
        </Button>
      ) : null}
    </li>
  );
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
    <div className="grid gap-4">
      {sections.map(({ key, heading, lines }) => (
        <section key={key} aria-label={heading} className="grid gap-1">
          {sections.length > 1 ? <SectionLabel className="px-2">{heading}</SectionLabel> : null}
          <ul className={detailed && key === 'blocked' ? 'grid gap-3' : 'grid gap-1'}>
            {lines.map(({ key: line, title, detail, badge, item, blocked }) => {
              const mark = badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null;
              return blocked ? (
                <BlockedCard
                  key={line}
                  blocked={blocked}
                  badge={mark}
                  detailed={detailed}
                  primary={detailed && lines.length === 1}
                  {...(onOpenSession ? { onOpenSession } : {})}
                />
              ) : (
                <Row
                  key={line}
                  title={title}
                  detail={detail}
                  badge={mark}
                  {...(onOpen && item !== undefined ? { onOpen: () => onOpen(item) } : {})}
                />
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** One saved report. Its numbers are those of that period and do not follow what happened later. */
export function ReportCard({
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
    <Panel>
      <PanelHeader>
        <span className="grid min-w-0 flex-1 gap-0.5 py-2">
          <span className="text-base font-semibold text-po-hi">
            {t('intelligence.objectives.report.title', 'Report from {title}', {
              title: authorName(t, positions, report.positionId),
            })}
          </span>
          <span className="text-sm text-po-dim">{reportPeriod(report, locale)}</span>
        </span>
      </PanelHeader>
      <PanelBody>
        <ul className="divide-y divide-po-border-soft">
          {rows.map((row) => {
            const { title, numbers, badge } = reportLine(t, positions, row, locale);
            return (
              <li key={row.positionId} className="flex items-start gap-3 py-2.5">
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="text-base font-semibold text-po-hi">{title}</span>
                  {numbers.map((number) => (
                    <span key={number} className="text-sm text-po-text [overflow-wrap:anywhere]">
                      {number}
                    </span>
                  ))}
                </span>
                <Badge tone={badge.tone}>{badge.text}</Badge>
              </li>
            );
          })}
        </ul>
      </PanelBody>
    </Panel>
  );
}

function List({
  client,
  workspaceId,
  size,
  detailed = false,
  onOpen,
  onOpenSession,
}: {
  client: ObjectivesClient | undefined;
  workspaceId: string | undefined;
  size: 'compact' | 'panel';
  detailed?: boolean;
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
      detailed={detailed}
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

/** The frame is Po's. What is inside is untrusted and reaches neither the network nor Po. */
export function PageFrame({
  title,
  detail,
  document,
  action,
  onBack,
}: {
  title: string;
  detail: string;
  document: string;
  action?: ReactNode;
  onBack?: () => void;
}) {
  const t = useT();
  return (
    <Panel className="flex min-h-[70vh] flex-col">
      <PanelHeader>
        {onBack ? (
          <Button variant="ghost" size="sm" className="-ml-2" onClick={onBack}>
            {t('intelligence.objectives.back', 'Back')}
          </Button>
        ) : null}
        <span className="grid min-w-0 flex-1 py-1.5">
          <span className="truncate text-base font-semibold text-po-hi">{title}</span>
          <span className="truncate text-sm text-po-dim">{detail}</span>
        </span>
        {action}
      </PanelHeader>
      <iframe sandbox="allow-scripts" title={title} srcDoc={document} className="block w-full flex-1 border-0" />
    </Panel>
  );
}

/** ponytail: read when the page opens. A page opened before a theme change keeps its theme until it is reopened. */
const currentTheme = (): 'light' | 'dark' =>
  getComputedStyle(document.documentElement).colorScheme.includes('dark') ? 'dark' : 'light';

function AssistantPage({
  client,
  positionId,
  viewId,
  onBack,
}: {
  client: ObjectivesClient | undefined;
  positionId: string;
  viewId: string;
  onBack?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { loaded, retry, refresh } = useAssistantPage(client, { positionId, viewId, theme: currentTheme() });
  if (loaded.state === 'loading')
    return <LoadingState size="page" label={t('intelligence.objectives.loading.page', 'Loading the page')} />;
  if (loaded.state === 'problem') return <Problem size="panel" problem={loaded.problem} onRetry={retry} />;
  const { title, tenure, createdAt, document, positions } = loaded.data;
  return (
    <PageFrame
      title={title}
      detail={t('intelligence.objectives.madeBy', 'Made by {name} · {time}', {
        name: makerName(t, positions, { positionId, tenure }),
        time: shownTime(t, createdAt, locale),
      })}
      document={document}
      action={
        loaded.data.version === undefined ? null : <Corrections client={client} page={loaded.data} refresh={refresh} />
      }
      {...(onBack ? { onBack } : {})}
    />
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid gap-0.5 py-2.5">
    <dt className="text-sm text-po-dim">{label}</dt>
    <dd className="whitespace-pre-wrap text-base text-po-text [overflow-wrap:anywhere]">{children}</dd>
  </div>
);

export function DecisionCard({
  decision,
  positions,
  state,
  unsent,
  onAnswer,
  onCheck,
  onBack,
}: {
  decision: PageDecision;
  positions: readonly PagePosition[];
  state: AnswerState;
  unsent?: Answer | undefined;
  onAnswer: (answer: Answer) => void;
  onCheck: () => void;
  onBack?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const move = targetMove(t, decision, locale);
  const locked = state === 'sending' || state === 'checking';
  const again = t('intelligence.objectives.retry', 'Try again');
  return (
    <Panel>
      <PanelHeader>
        <span className="grid min-w-0 flex-1 gap-0.5 py-2">
          <span className="text-base font-semibold text-po-hi">{decisionTitle(t, positions, decision)}</span>
          <span className="text-sm text-po-dim">{decisionDetail(t, positions, decision, locale)}</span>
        </span>
      </PanelHeader>
      <PanelBody>
        {move ? (
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded border border-po-border p-3">
              <span className="block text-sm text-po-dim">{t('intelligence.objectives.now', 'Now')}</span>
              <span className="text-lg font-semibold text-po-hi tabular-nums">{move.now}</span>
            </div>
            <div className="rounded border border-po-green p-3">
              <span className="block text-sm text-po-dim">
                {t('intelligence.objectives.ifApproved', 'If you approve')}
              </span>
              <span className="text-lg font-semibold text-po-hi tabular-nums">{move.next}</span>
            </div>
          </div>
        ) : null}
        <dl className="divide-y divide-po-border-soft">
          {decisionFacts(t, positions, decision, locale).map(({ id, label, value }) => (
            <Fact key={id} label={label}>
              {value}
            </Fact>
          ))}
        </dl>
        <div className="flex gap-2 pt-1">
          {mayAnswer(state) ? (
            <>
              <Button
                variant="primary"
                loading={state === 'sending'}
                disabled={locked}
                onClick={() => onAnswer('approve')}
              >
                {unsent === 'approve' ? again : t('intelligence.objectives.approve', 'Approve')}
              </Button>
              <Button variant="outline" disabled={locked} onClick={() => onAnswer('decline')}>
                {unsent === 'decline' ? again : t('intelligence.objectives.decline', 'Decline')}
              </Button>
            </>
          ) : null}
          {state === 'unknown' ? (
            <Button variant="outline" onClick={onCheck}>
              {t('intelligence.objectives.check', 'Check now')}
            </Button>
          ) : null}
          {!mayAnswer(state) && onBack ? (
            <Button variant="ghost" onClick={onBack}>
              {t('intelligence.objectives.back', 'Back')}
            </Button>
          ) : null}
        </div>
        <p role="status" className="pt-2 text-sm text-po-dim">
          {answerNote(t, state, move?.next)}
        </p>
      </PanelBody>
    </Panel>
  );
}

function Decision({
  client,
  decisionId,
  onBack,
}: {
  client: ObjectivesClient | undefined;
  decisionId: string;
  onBack?: () => void;
}) {
  const t = useT();
  const { loaded, retry, state, unsent, answer, check } = useDecision(client, decisionId);
  if (loaded.state === 'loading')
    return <LoadingState size="panel" label={t('intelligence.objectives.loading.decision', 'Loading the decision')} />;
  if (loaded.state === 'problem') return <Problem size="panel" problem={loaded.problem} onRetry={retry} />;
  return (
    <DecisionCard
      decision={loaded.data.decision}
      positions={loaded.data.positions}
      state={state}
      unsent={unsent}
      onAnswer={answer}
      onCheck={check}
      {...(onBack ? { onBack } : {})}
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
    return <LoadingState size="panel" label={t('intelligence.objectives.loading.report', 'Loading the report')} />;
  if (loaded.state === 'problem') return <Problem size="panel" problem={loaded.problem} onRetry={retry} />;
  return <ReportCard report={loaded.data.report} rows={loaded.data.rows} positions={loaded.data.positions} />;
}

export function ObjectivesPage({
  dashboardApi,
  pageItemId,
  openPage,
  openSession,
  renderPageHeader,
}: WebPluginSlotProps) {
  const t = useT();
  const client = useObjectivesClient(dashboardApi?.request);
  const item = parseItem(pageItemId);
  const back = openPage ? { onBack: () => openPage(PAGE) } : {};
  return (
    <>
      {renderPageHeader?.({ title: t('intelligence.objectives.name', 'Objectives') })}
      <div
        className={
          'mx-auto w-full p-4 sm:p-6 ' + (item?.kind === 'view' ? 'max-w-4xl' : item ? 'max-w-md' : 'max-w-3xl')
        }
      >
        {item?.kind === 'decision' ? (
          <Decision key={item.decisionId} client={client} decisionId={item.decisionId} {...back} />
        ) : item?.kind === 'view' ? (
          <AssistantPage client={client} positionId={item.positionId} viewId={item.viewId} {...back} />
        ) : item?.kind === 'report' ? (
          <Report client={client} positionId={item.positionId} start={item.start} />
        ) : (
          <Panel>
            <PanelBody>
              <List
                client={client}
                workspaceId={dashboardApi?.workspaceId}
                size="compact"
                detailed
                onOpenSession={openSession && ((sessionId) => openSession(sessionId))}
                {...(openPage ? { onOpen: (next: string) => openPage(PAGE, next) } : {})}
              />
            </PanelBody>
          </Panel>
        )}
      </div>
    </>
  );
}
