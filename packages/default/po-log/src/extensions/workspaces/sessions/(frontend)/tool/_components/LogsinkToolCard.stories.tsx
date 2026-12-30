import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { LogsinkCardSummary } from '../_lib/logsinkToolRender';
import { LogsinkToolCardView } from './LogsinkToolCardView';

type FixtureState = 'populated' | 'history' | 'empty' | 'missing' | 'query-error' | 'running';

function makeFixture(
  rest: Omit<LogsinkCardSummary, 'hasEvidence' | 'formatEvidence'>,
  evidence: string,
): LogsinkCardSummary {
  return {
    ...rest,
    hasEvidence: evidence.length > 0,
    formatEvidence: () => evidence,
  };
}

const populated: LogsinkCardSummary = makeFixture(
  {
    state: 'populated',
    scope: 'This session',
    heading: 'Captured agent issues',
    summary: '24 occurrences · 4 incidents',
    coverage: 'Coverage 100% · 412 of 412 records scanned',
    tools: [{ name: 'bash', count: 3 }],
    note: 'Repeated events may describe one incident. Session key filters match by 32-bit hash.',
  },
  JSON.stringify(
    {
      scope: { kind: 'session', sessionId: 'id_27a54d81' },
      data: {
        scanned: 412,
        matchingLogs: 412,
        uniqueIncidents: 4,
        totalIssues: 24,
        coveragePercent: 100,
        truncated: false,
        byTool: { bash: 3 },
      },
    },
    null,
    2,
  ),
);

const fixtures: Record<FixtureState, LogsinkCardSummary> = {
  populated,
  history: makeFixture(
    {
      state: 'history',
      scope: 'History · 2026-01-15T00:00:00Z · 2026-01-16T00:00:00Z · Session key id_27a54d81',
      heading: populated.heading,
      summary: populated.summary,
      coverage: populated.coverage,
      tools: populated.tools,
      note: populated.note,
    },
    JSON.stringify(
      {
        scope: { kind: 'history', startTime: '2026-01-15T00:00:00Z', endTime: '2026-01-16T00:00:00Z' },
        data: {
          scanned: 12,
          matchingLogs: 12,
          uniqueIncidents: 2,
          totalIssues: 2,
          coveragePercent: 100,
          truncated: false,
        },
      },
      null,
      2,
    ),
  ),
  empty: makeFixture(
    {
      state: 'empty',
      scope: 'This session',
      heading: 'No captured records in this window.',
      note: 'This does not establish that the run was healthy.',
    },
    JSON.stringify({ scope: { kind: 'session' }, data: { scanned: 0, matchingLogs: 0, issues: [] } }, null, 2),
  ),
  missing: makeFixture(
    {
      state: 'missing',
      scope: 'This session',
      heading: 'No retained log database is available.',
      note: 'No collector changes were made.',
    },
    JSON.stringify({ scope: { kind: 'session' }, data: { available: false, reason: 'missing-database' } }, null, 2),
  ),
  'query-error': makeFixture(
    {
      state: 'query-error',
      scope: 'This session',
      heading: 'Log query could not be completed.',
      note: 'No collector changes were made.',
    },
    JSON.stringify({ code: 'query-error', message: 'Retained data could not be read.' }, null, 2),
  ),
  running: makeFixture(
    {
      state: 'running',
      scope: 'This session',
      heading: 'Reading captured agent evidence',
      note: 'Only retained records are inspected.',
    },
    '',
  ),
};

function Card({ state, expanded = false }: { state: FixtureState; expanded?: boolean }) {
  return (
    <LogsinkToolCardView
      {...toolMessagePropsFixture({
        toolName: state === 'missing' ? 'logsink_status' : 'logsink_agent_issues',
        running: state === 'running',
        isError: state === 'query-error',
      }).props}
      fixture={fixtures[state]}
      defaultExpanded={expanded}
    />
  );
}

function StoryFrame({ state, expanded = false }: { state: FixtureState; expanded?: boolean }) {
  return (
    <div className="w-full max-w-2xl bg-po-bg p-6">
      <Card state={state} expanded={expanded} />
    </div>
  );
}

const meta = {
  title: 'Log/LogsinkToolCard',
  component: StoryFrame,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex w-full max-w-2xl flex-col gap-6 bg-po-bg p-6">
      <Card state="populated" />
      <Card state="history" />
      <Card state="empty" />
      <Card state="missing" />
      <Card state="query-error" />
      <Card state="running" />
    </div>
  ),
};

export const Populated = { render: () => <StoryFrame state="populated" /> };
export const History = { render: () => <StoryFrame state="history" /> };
export const Empty = { render: () => <StoryFrame state="empty" /> };
export const Missing = { render: () => <StoryFrame state="missing" /> };
export const QueryError = { render: () => <StoryFrame state="query-error" /> };
export const Running = { render: () => <StoryFrame state="running" /> };
export const Expanded = { render: () => <StoryFrame state="populated" expanded /> };

export const Narrow = {
  render: () => (
    <div className="w-90">
      <Playground.render />
    </div>
  ),
};

export const Dark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      <StoryFrame state="populated" />
    </>
  ),
};

export const StatesDark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      <Playground.render />
    </>
  ),
};

export const ExpandedDark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      <StoryFrame state="populated" expanded />
    </>
  ),
};
