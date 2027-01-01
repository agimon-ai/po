import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Panel, PoNativeProvider } from '@agimon-ai/po-native-components';
import { createElement, type ReactNode, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { ScopedTheme, UnistylesRuntime } from 'react-native-unistyles';

import { type AnswerState, decisionItem, reportItem, viewItem } from '../_lib/objectivesModel';
import { useObjectivesClient } from '../_lib/useObjectivesClient.native';
import { Corrections as CorrectionsSheet } from './Corrections.native';
import {
  corrections,
  decision,
  objectivesRequest,
  overview,
  positions,
  report,
  reportRows,
  type Scenario,
} from './objectives.fixtures';
import { DecisionScreen, ObjectivesPage, ObjectivesTile } from './ObjectivesSurfaces.native';

const meta = { title: 'Native/Objectives', tags: ['style-system', 'native'] };
export default meta;

function Phone({ dark, children }: { dark?: boolean; children: ReactNode }) {
  const { height, width } = useWindowDimensions();
  const scheme = dark === undefined ? undefined : dark ? 'dark' : 'light';
  if (scheme !== undefined) {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }
  const frame = (
    <PoNativeProvider>
      <View style={{ height, width }}>{children}</View>
    </PoNativeProvider>
  );
  return scheme === undefined ? frame : <ScopedTheme name={scheme}>{frame}</ScopedTheme>;
}

function overviewRequest(scenario: Scenario): (input: string, init?: RequestInit) => Promise<Response> {
  const base = objectivesRequest(scenario);
  return async (input, init) => {
    const path = input.split('?')[0]!;
    if (scenario === 'filled' && path.endsWith('/overview'))
      return Response.json({
        alerts: overview.alerts ?? [],
        reports: overview.reports ?? [],
        positions: overview.positions,
      });
    if (scenario === 'filled' && path.endsWith('/decisions'))
      return Response.json({ decisions: overview.decisions, positions: overview.positions });
    if (scenario === 'filled' && path.endsWith('/views'))
      return Response.json({ views: overview.views, positions: overview.positions });
    if (scenario === 'filled' && path.includes('/reports/'))
      return Response.json({ report, rows: reportRows, positions: overview.positions });
    return base(input, init);
  };
}

/** The app draws this in a locked web view. The story stands in with an equally closed frame. */
const slotProps = (scenario: Scenario, withOverview = false): WebPluginSlotProps =>
  ({
    dashboardApi: {
      key: 'story',
      request: withOverview ? overviewRequest(scenario) : objectivesRequest(scenario),
    },
    openPage: () => undefined,
    openSession: () => undefined,
    renderStoryPreview: ({ html, title }: { html: string; title: string }) =>
      createElement('iframe', { sandbox: '', title, srcDoc: html, style: { flex: 1, border: 0 } }),
  }) as unknown as WebPluginSlotProps;

function PageStory({ item, dark, withOverview = false }: { item?: string; dark?: boolean; withOverview?: boolean }) {
  const [props] = useState(() => slotProps('filled', withOverview));
  return (
    <Phone {...(dark === undefined ? {} : { dark })}>
      <ObjectivesPage {...props} {...(item === undefined ? {} : { pageItemId: item })} />
    </Phone>
  );
}

function TileStory({ scenario }: { scenario: Scenario }) {
  const [props] = useState(() => slotProps(scenario));
  return (
    <Panel>
      <ObjectivesTile {...props} />
    </Panel>
  );
}

const Answer = ({ state, dark }: { state: AnswerState; dark?: boolean }) => (
  <Phone {...(dark === undefined ? {} : { dark })}>
    <DecisionScreen
      decision={decision}
      positions={positions}
      state={state}
      unsent={state === 'not-sent' ? 'approve' : undefined}
      onAnswer={() => undefined}
      onCheck={() => undefined}
    />
  </Phone>
);

function CorrectionsStory({ dark }: { dark?: boolean }) {
  const [request] = useState(() => objectivesRequest('filled'));
  const client = useObjectivesClient(request);
  const page = { positionId: 'director', tenure: 1, viewId: 'week', title: 'Sales this week', createdAt: 0 };
  return (
    <Phone {...(dark === undefined ? {} : { dark })}>
      <CorrectionsSheet
        client={client}
        page={{ ...page, version: 3, document: '', corrections, positions }}
        defaultOpen
      />
    </Phone>
  );
}

export const Tiles = {
  render: () => (
    <Phone>
      <View style={{ padding: 16, gap: 16 }}>
        {(['filled', 'empty', 'offline', 'failed'] as const).map((scenario) => (
          <TileStory key={scenario} scenario={scenario} />
        ))}
      </View>
    </Phone>
  ),
};
export const List = { render: () => <PageStory /> };
export const Overview = { render: () => <PageStory withOverview /> };
export const OverviewDark = { render: () => <PageStory withOverview dark /> };
export const Report = { render: () => <PageStory item={reportItem(report)} withOverview /> };
export const ReportDark = { render: () => <PageStory item={reportItem(report)} withOverview dark /> };
export const AssistantPage = { render: () => <PageStory item={viewItem('director', 'week')} /> };
export const Corrections = { render: () => <CorrectionsStory /> };
export const CorrectionsDark = { render: () => <CorrectionsStory dark /> };
export const Decision = { render: () => <PageStory item={decisionItem('raise')} /> };
export const DecisionDark = { render: () => <PageStory item={decisionItem('raise')} dark /> };
export const Sending = { render: () => <Answer state="sending" /> };
export const Checking = { render: () => <Answer state="checking" /> };
export const Unknown = { render: () => <Answer state="unknown" /> };
export const Approved = { render: () => <Answer state="approved" /> };
export const NotSent = { render: () => <Answer state="not-sent" /> };
