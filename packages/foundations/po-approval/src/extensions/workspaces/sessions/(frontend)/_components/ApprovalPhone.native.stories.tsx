/**
 * The phone approval journey, end to end, built from the production components with deterministic fixtures:
 * Home attention, the Activity loading row and fallback, the card (report row, files, calendar without a
 * schedule), the evidence viewer with navigation, and the pinned report viewer.
 */
import {
  ActivityIcon,
  Button,
  EmptyState,
  fontOf,
  IconColorContext,
  LoadingState,
  PoNativeProvider,
  ShieldIcon,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import { buildPinnedHtmlReportDocument } from '../_lib/approvalActivityModel';
import {
  approvalScreenshotFixture,
  calendarApprovalCard,
  homeApprovalFixtures,
  multiHostCards,
  reportCard,
  reportHtmlFixture,
} from '../_lib/approvalFixtures';
import { ApprovalActivitySection } from './ApprovalActivitySection.native';
import { ApprovalEvidenceViewer } from './ApprovalEvidenceModal.native';
import { ApprovalReportView } from './ApprovalReportView.native';
import { HomeApprovals } from './HomeApprovals.native';

// Approved target; baselines in .tmp/design/po-approval/native-approval/approved/.
export default { title: 'Approval/ApprovalPhone (native)', tags: ['style-system', 'native'] };

type Scheme = 'light' | 'dark';

/** A 390 point phone column on the app background. */
function Phone({ scheme, children, footer }: { scheme: Scheme; children: ReactNode; footer?: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <ScrollView style={styles.grow} contentContainerStyle={styles.body}>
          {children}
        </ScrollView>
        {footer ? <View style={styles.footer}>{footer}</View> : null}
      </View>
    </PoNativeProvider>
  );
}

const noop = () => undefined;

/** One release request with a report and files, from one computer. */
const homeOne = multiHostCards.slice(0, 1);
/** Three requests from two computers and two workspaces. */
const homeThree = [...multiHostCards, homeApprovalFixtures[1]!];

function HomeStory({
  scheme,
  approvals,
  offline,
}: {
  scheme: Scheme;
  approvals: typeof homeApprovalFixtures;
  offline?: boolean;
}) {
  return (
    <Phone scheme={scheme}>
      <HomeApprovals
        approvals={approvals}
        {...(offline ? { offline: true, onRetry: noop } : {})}
        onDecide={noop}
        onDismiss={noop}
        onOpenSession={noop}
        renderEvidence={() => null}
        renderReport={() => null}
      />
    </Phone>
  );
}

/** The Activity sheet's Approval card while the request loads, as the phone shell draws it. */
function WaitingGroup({ scheme, settled }: { scheme: Scheme; settled?: boolean }) {
  return (
    <Phone scheme={scheme}>
      <View style={styles.card}>
        <View style={styles.cardHead}>
          <IconColorContext.Provider value="hi">
            <ShieldIcon />
          </IconColorContext.Provider>
          <Text style={styles.cardName}>Approval</Text>
        </View>
        {settled ? (
          <EmptyState
            size="inline"
            title="This request may have been answered elsewhere."
            action={{ label: 'Retry', onAction: noop }}
          />
        ) : (
          <LoadingState size="inline" label="Loading waiting request..." />
        )}
      </View>
      <View style={styles.card}>
        <View style={styles.cardHead}>
          <ActivityIcon size={20} />
          <Text style={styles.cardName}>Tasks</Text>
        </View>
        <Text style={styles.meta}>Idle</Text>
      </View>
    </Phone>
  );
}

function CardStory({ scheme, card }: { scheme: Scheme; card: ApprovalCardWire }) {
  return (
    <Phone scheme={scheme}>
      <ApprovalActivitySection
        approvals={[card]}
        onDecide={noop}
        onDismiss={noop}
        renderEvidence={() => null}
        renderReport={() => null}
      />
    </Phone>
  );
}

/** A calendar request from an older Po: no Schedule detail, so it can only be rejected. */
const calendarMissingSchedule: ApprovalCardWire = {
  ...calendarApprovalCard,
  id: 'calendar-missing-schedule',
  details: (calendarApprovalCard.details ?? []).filter(({ label }) => label !== 'Schedule' && label !== 'At a glance'),
};

const screenshotBase64 = btoa(decodeURIComponent(approvalScreenshotFixture.slice('data:image/svg+xml,'.length)));

function EvidenceStory({ scheme, kind }: { scheme: Scheme; kind: 'image' | 'text' }) {
  return (
    <Phone
      scheme={scheme}
      footer={
        <Button variant="outline" size="card" onPress={noop}>
          Back to request
        </Button>
      }
    >
      <ApprovalEvidenceViewer
        label={kind === 'image' ? 'startup.png' : 'checks.log'}
        index={kind === 'image' ? 1 : 0}
        count={3}
        onMove={noop}
        body={
          kind === 'image'
            ? {
                kind: 'ready',
                label: 'startup.png',
                mimeType: 'image/svg+xml',
                encoding: 'base64',
                content: screenshotBase64,
                sizeBytes: 245_760,
                sha256: 'ab'.repeat(32),
              }
            : {
                kind: 'ready',
                label: 'checks.log',
                mimeType: 'text/plain',
                encoding: 'utf8',
                content: ['412 passed, 0 failed', 'lint: clean', 'typecheck: clean', 'bundle: 1.8 MB (-2%)'].join('\n'),
                sizeBytes: 18_432,
                sha256: 'cd'.repeat(32),
              }
        }
      />
    </Phone>
  );
}

const reportDocument = buildPinnedHtmlReportDocument(reportHtmlFixture, 'reports/release-v1.3.html', []);

function ReportStory({ scheme }: { scheme: Scheme }) {
  return (
    <Phone
      scheme={scheme}
      footer={
        <Button variant="outline" size="card" onPress={noop}>
          Back to request
        </Button>
      }
    >
      <View style={styles.report}>
        <ApprovalReportView
          title="Release readiness report"
          path="reports/release-v1.3.html"
          sizeBytes={43_008}
          sha256={'ef'.repeat(32)}
          body={{ kind: 'ready', html: reportDocument.html, omittedImages: ['evidence/startup.png'] }}
          renderFilePreview={({ html }) => (
            <Text selectable style={styles.mono} numberOfLines={12}>
              {html
                .replace(/<[^>]+>/gu, ' ')
                .replace(/\s+/gu, ' ')
                .trim()}
            </Text>
          )}
        />
      </View>
    </Phone>
  );
}

const styles = StyleSheet.create((theme) => ({
  phone: { width: 390, height: 844, backgroundColor: theme.colors.bg },
  grow: { flex: 1 },
  body: { padding: theme.spacing(4), gap: theme.spacing(3) },
  footer: {
    padding: theme.spacing(4),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  report: { height: 640 },
  card: {
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  cardName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.semibold,
    flex: 1,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  mono: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.text },
}));

export const Playground = { render: () => <HomeStory scheme="dark" approvals={homeOne} /> };
export const HomeOne = { render: () => <HomeStory scheme="dark" approvals={homeOne} /> };
export const HomeOneLight = { render: () => <HomeStory scheme="light" approvals={homeOne} /> };
export const HomeThree = { render: () => <HomeStory scheme="dark" approvals={homeThree} /> };
export const HomeThreeLight = {
  render: () => <HomeStory scheme="light" approvals={homeThree} />,
};
export const HomeOffline = { render: () => <HomeStory scheme="dark" approvals={homeOne} offline /> };
export const HomeOfflineLight = {
  render: () => <HomeStory scheme="light" approvals={homeOne} offline />,
};
export const ActivityLoading = { render: () => <WaitingGroup scheme="dark" /> };
export const ActivityLoadingLight = { render: () => <WaitingGroup scheme="light" /> };
export const ActivityResolvedElsewhere = { render: () => <WaitingGroup scheme="dark" settled /> };
export const ActivityResolvedElsewhereLight = { render: () => <WaitingGroup scheme="light" settled /> };
export const CardReport = { render: () => <CardStory scheme="dark" card={reportCard} /> };
export const CardReportLight = { render: () => <CardStory scheme="light" card={reportCard} /> };
export const CardCalendarMissingSchedule = { render: () => <CardStory scheme="dark" card={calendarMissingSchedule} /> };
export const CardCalendarMissingScheduleLight = {
  render: () => <CardStory scheme="light" card={calendarMissingSchedule} />,
};
export const EvidenceImageViewer = { render: () => <EvidenceStory scheme="dark" kind="image" /> };
export const EvidenceImageViewerLight = { render: () => <EvidenceStory scheme="light" kind="image" /> };
export const EvidenceMultiItem = { render: () => <EvidenceStory scheme="dark" kind="text" /> };
export const EvidenceMultiItemLight = { render: () => <EvidenceStory scheme="light" kind="text" /> };
export const ReportViewer = { render: () => <ReportStory scheme="dark" /> };
export const ReportViewerLight = { render: () => <ReportStory scheme="light" /> };
