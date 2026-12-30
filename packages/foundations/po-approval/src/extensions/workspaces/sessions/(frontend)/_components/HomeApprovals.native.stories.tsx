import {
  Badge,
  Button,
  EmptyState,
  FileIcon,
  fontOf,
  InfoStrip,
  Panel,
  PoNativeProvider,
  SectionLabel,
  ShieldIcon,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import {
  approvalOrigin,
  buildPinnedHtmlReportDocument,
  formatBytes,
  type HomeApproval,
} from '../_lib/approvalActivityModel';
import { goneCard, homeApprovalFixtures, journeyFixtures, pileFixtures } from '../_lib/approvalFixtures';
import { HomeApprovals } from './HomeApprovals.native';
import type { HomeApprovalsProps } from './HomeApprovals.types';

/** Home's column above "Waiting on you", with answers resolving locally so the states can be tried. */
function HomeTarget({
  approvals,
  scheme = 'dark',
  ...start
}: { approvals: readonly HomeApproval[]; scheme?: 'light' | 'dark' } & Pick<
  HomeApprovalsProps,
  'startAt' | 'startCard'
>) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [items, setItems] = useState(approvals);
  const drop = (target: HomeApproval) => setItems((current) => current.filter((item) => item !== target));
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <HomeApprovals
          approvals={items}
          onDecide={(target, decision) =>
            decision === 'approve'
              ? setItems((current) =>
                  current.map((item) =>
                    item === target ? { ...item, card: { ...item.card, state: 'approved' as const } } : item,
                  ),
                )
              : drop(target)
          }
          onDismiss={drop}
          onOpenSession={() => undefined}
          {...start}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = { title: 'Approval/HomeApprovals (native)', tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Populated = { render: () => <HomeTarget approvals={homeApprovalFixtures} /> };
/** 27 requests from three sessions: one at a time, waiting ones first, approved ones at the end. */
export const Pile = { render: () => <HomeTarget approvals={pileFixtures} /> };
export const PileLight = { render: () => <HomeTarget approvals={pileFixtures} scheme="light" /> };
export const PopulatedLight = { render: () => <HomeTarget approvals={homeApprovalFixtures} scheme="light" /> };
export const SessionGone = {
  render: () => (
    <HomeTarget
      approvals={[
        {
          sessionId: 'session-old',
          card: { ...goneCard, sessionName: 'Release v1.2', workspaceName: 'po-studio' },
        },
      ]}
    />
  ),
};
export const AnswerRefused = {
  render: () => (
    <HomeTarget
      approvals={homeApprovalFixtures.map((item, index) =>
        index === 0 ? { ...item, error: 'This approval already changed. Its card shows where it is now.' } : item,
      )}
    />
  ),
};
/** Nothing waits: the section draws nothing. */
export const Empty = { render: () => <HomeTarget approvals={[]} /> };
/** The approved journey, frame 1 on a phone: request 3 of 27 from Release v1.3. */
export const Journey = { render: () => <HomeTarget approvals={journeyFixtures} startAt={2} scheme="light" /> };
export const JourneyDark = { render: () => <HomeTarget approvals={journeyFixtures} startAt={2} /> };
export const JourneyRejecting = {
  render: () => (
    <HomeTarget
      approvals={journeyFixtures}
      startAt={2}
      scheme="light"
      startCard={{ startRejecting: 'Use the cached dependencies instead' }}
    />
  ),
};

const styles = StyleSheet.create((theme) => ({
  screen: { backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4) },
}));

// Step 6 target stories (Gate A). Presentational compositions from shared native components only; the
// production Home section is untouched until the targets are approved.

const reportHtml =
  '<html><head><link rel="stylesheet" href="report.css"></head><body><h1>Release readiness</h1><img src="chart.png"></body></html>';
const reportDocument = buildPinnedHtmlReportDocument(
  reportHtml,
  'approvals/release-v1-3/report.html',
  [
    { path: 'approvals/release-v1-3/report.css', mimeType: 'text/css', encoding: 'utf8', content: 'h1{margin:0}' },
    { path: 'approvals/release-v1-3/chart.png', mimeType: 'image/png', encoding: 'base64', content: 'A'.repeat(400) },
  ],
  { maxChars: 600 },
);

const releaseCard: ApprovalCardWire = {
  id: 'target-home-release',
  toolCallId: 'target-home-release-call',
  revision: 1,
  state: 'pending',
  requirement: 'human',
  operation: { kind: 'tool', name: 'release.publish' },
  source: 'Release',
  title: 'Publish release v1.3 to the stable channel?',
  summary: 'The assistant finished the checks. Approve to publish, or reject to keep it in staging.',
  sessionName: 'Release v1.3',
  workspaceName: 'po-studio',
  workspaceId: 'ws-po-studio',
  hostLabel: 'Studio Mac',
  report: { path: 'approvals/release-v1-3/report.html', label: 'Release readiness report' },
  artifactFolder: 'approvals/release-v1-3',
};

const docsCard: ApprovalCardWire = {
  id: 'target-home-docs',
  toolCallId: 'target-home-docs-call',
  revision: 1,
  state: 'pending',
  requirement: 'human',
  operation: { kind: 'tool', name: 'files.write' },
  source: 'Files',
  title: 'Replace the onboarding guide?',
  summary: 'Rewrites docs/onboarding.md with the reviewed draft.',
  sessionName: 'Docs refresh',
  workspaceName: 'po-studio',
  workspaceId: 'ws-po-studio',
  hostLabel: 'Build box',
};

function HomeFrame({ scheme = 'light', children }: { scheme?: 'light' | 'dark'; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const { height } = useWindowDimensions();
  return (
    <PoNativeProvider>
      <ScrollView
        style={[styles.screen, { minHeight: height }]}
        contentContainerStyle={[styles.content, target.center]}
      >
        <View style={target.column}>{children}</View>
      </ScrollView>
    </PoNativeProvider>
  );
}

function WorkspaceHeading({ workspace, count }: { workspace?: string; count: number }) {
  return (
    <View style={target.row}>
      <SectionLabel>{workspace ? `Approvals in ${workspace}` : 'Approvals in this workspace'}</SectionLabel>
      {count > 0 ? (
        <Text style={[target.meta, target.push]}>
          {count === 1 ? '1 needs a decision' : `${count} need a decision`}
        </Text>
      ) : null}
    </View>
  );
}

function DecisionRow({ later = 'Review', folder = false }: { later?: string; folder?: boolean }) {
  return (
    <View style={target.row}>
      <Button size="md" variant="primary">
        Approve
      </Button>
      <Button size="md" variant="danger-outline">
        Reject
      </Button>
      <Button size="md" variant="ghost">
        {later}
      </Button>
      {folder ? (
        <Button size="sm" variant="ghost" style={target.push}>
          Open folder
        </Button>
      ) : null}
    </View>
  );
}

function HomeCard({ card, multiHost = false }: { card: ApprovalCardWire; multiHost?: boolean }) {
  return (
    <Panel style={target.card}>
      <View style={target.row}>
        <Text style={[target.meta, target.grow]} numberOfLines={1}>
          {approvalOrigin(card, undefined, { includeHost: multiHost })}
        </Text>
      </View>
      <Text accessibilityRole="header" style={target.title}>
        {card.title}
      </Text>
      <Text style={target.body}>{card.summary}</Text>
      {card.report ? (
        <View style={target.report}>
          <FileIcon color="hi" />
          <View style={target.grow}>
            <Text style={target.strong}>{card.report.label}</Text>
            <Text style={target.meta}>Saved when requested · {formatBytes(48_200)}</Text>
          </View>
          <Button size="sm" variant="secondary">
            Open report
          </Button>
        </View>
      ) : null}
      <DecisionRow folder={card.artifactFolder !== undefined} />
    </Panel>
  );
}

export const WorkspaceScoped = {
  render: () => (
    <HomeFrame>
      <WorkspaceHeading workspace="po-studio" count={2} />
      <HomeCard card={releaseCard} />
      <HomeCard card={docsCard} />
    </HomeFrame>
  ),
};
export const WorkspaceScopedEmpty = {
  render: () => (
    <HomeFrame>
      <WorkspaceHeading workspace="po-studio" count={0} />
      <EmptyState
        size="compact"
        icon={<ShieldIcon />}
        title="Nothing needs your approval"
        description="Requests from sessions in po-studio show up here."
      />
    </HomeFrame>
  ),
};
/** Several computers share this queue, so each card names the computer it came from. */
export const MultiHostOrigin = {
  render: () => (
    <HomeFrame scheme="dark">
      <WorkspaceHeading workspace="po-studio" count={2} />
      <HomeCard card={releaseCard} multiHost />
      <HomeCard card={docsCard} multiHost />
    </HomeFrame>
  ),
};
/** Open report on Home: a full-screen view of the pinned copy, with a calm note for images left out. */
export const HomeReportOpen = {
  render: () => (
    <HomeFrame>
      <View style={target.row}>
        <Button size="sm" variant="ghost">
          Back
        </Button>
        <Text style={[target.strong, target.grow]} numberOfLines={1}>
          Release readiness report
        </Text>
        <Button size="sm" variant="ghost">
          Open folder
        </Button>
      </View>
      <View style={target.row}>
        <Text style={target.meta}>Saved when requested · {formatBytes(48_200)}</Text>
        <Badge tone="green">Verified</Badge>
      </View>
      {reportDocument.omittedImages.length > 0 ? (
        <InfoStrip
          message={
            reportDocument.omittedImages.length === 1
              ? '1 image is too large to show here.'
              : `${reportDocument.omittedImages.length} images are too large to show here.`
          }
        />
      ) : null}
      <Panel style={target.card}>
        <Text accessibilityRole="header" style={target.title}>
          Release readiness
        </Text>
        <Text style={target.body}>All 1,284 tests passed. The smoke test on staging finished without errors.</Text>
        <Text style={target.body}>Rollback stays available for 24 hours after publishing.</Text>
      </Panel>
      <DecisionRow later="Later" />
    </HomeFrame>
  ),
};

const target = StyleSheet.create((theme) => ({
  center: { alignItems: 'center' },
  column: { width: '100%', maxWidth: 560, gap: theme.spacing(3) },
  card: { padding: theme.spacing(4), gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), flexWrap: 'wrap' },
  push: { marginLeft: 'auto' },
  grow: { flex: 1 },
  report: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  strong: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
}));
