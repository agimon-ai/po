import {
  Badge,
  Button,
  EmptyState,
  FileIcon,
  FilePreview,
  fontOf,
  ImageIcon,
  InfoStrip,
  Input,
  KebabIcon,
  Panel,
  PoNativeProvider,
  SectionLabel,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Image, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import { formatBytes, formatDetailLabel, splitEvidenceDetails } from '../_lib/approvalActivityModel';
import {
  approvalScreenshotFixture,
  approvalVoiceFixture,
  approvedCard,
  askCard,
  browserLongTextCard,
  browserTextCard,
  browserTextUnavailableCard,
  calendarApprovalCard,
  calendarApprovalFixture,
  type CalendarApprovalStoryState,
  extensionApprovalCard,
  goneCard,
  humanCard,
  interruptedCard,
  interruptedObjective,
  objectiveProposal,
  longCard,
  runningCard,
  mcpDeleteCard,
  workflowRepairCard,
} from '../_lib/approvalFixtures';
import { ApprovalActivitySection, ApprovalCard } from './ApprovalActivitySection.native';
import { ApprovalAttentionRow } from './ApprovalAttentionRow.native';

/** The Activity sheet's column, with answers resolving locally so the states can be tried. */
function SheetTarget({
  approvals,
  scheme = 'light',
  armedCard,
  error,
  attention,
  offline,
}: {
  approvals: readonly ApprovalCardWire[];
  scheme?: 'light' | 'dark';
  armedCard?: Pick<ApprovalCardWire, 'id' | 'revision'>;
  error?: string;
  attention?: 'prompt' | 'deferred';
  offline?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [cards, setCards] = useState(approvals);
  const [transient, setTransient] = useState(attention === 'prompt');
  const [feedback, setFeedback] = useState('');
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <ApprovalActivitySection
          approvals={cards}
          offline={offline === true}
          handoff={
            attention
              ? {
                  transient,
                  transfer: () => setTransient(!transient),
                  feedback: () => feedback,
                  setFeedback: (_, text) => setFeedback(text),
                  pause: () => undefined,
                }
              : undefined
          }
          {...(error === undefined ? {} : { error })}
          {...(cards[0] ? { voice: approvalVoiceFixture(cards[0], armedCard) } : {})}
          onDecide={(card, decision) =>
            setCards((current) =>
              decision === 'approve'
                ? current.map((item) => (item.id === card.id ? { ...item, state: 'approved' as const } : item))
                : current.filter((item) => item.id !== card.id),
            )
          }
          onDismiss={(card) => setCards((current) => current.filter((item) => item.id !== card.id))}
        />
      </View>
    </PoNativeProvider>
  );
}

const reviewArtifacts = [
  { label: 'Visible area screenshot', path: 'visible-area.png' },
  { label: 'Full-page screenshot', path: 'full-page.png' },
];

function ScreenshotFixture({ path }: { path: string }) {
  return (
    <FilePreview
      scopeKey="approval-story"
      preview={{ path, content: '', mimeType: 'image/png' }}
      media={{ data: approvalScreenshotFixture, mimeType: 'image/svg+xml' }}
      renderMediaPreview={({ data }) => (
        <Image
          resizeMode="contain"
          style={styles.screenshot}
          source={{ uri: data }}
          accessibilityLabel="Example page screenshot"
        />
      )}
      onOpen={() => undefined}
    />
  );
}

import { desktopCard, desktopSource } from '../_lib/approvalFixtures';
function SingleCardTarget({
  privatePreview = false,
  card,
  scheme = 'light',
  showContext = false,
  review = showContext,
}: {
  card: ApprovalCardWire;
  scheme?: 'light' | 'dark';
  privatePreview?: boolean;
  showContext?: boolean;
  review?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const { height } = useWindowDimensions();
  return (
    <PoNativeProvider>
      <View style={[styles.screen, { height }]}>
        <ApprovalCard
          liveSource={privatePreview ? desktopSource : undefined}
          card={showContext ? { ...card, artifacts: reviewArtifacts } : card}
          {...(review ? { startExpanded: true } : { startRejecting: '' })}
          renderArtifact={(path) => <ScreenshotFixture path={path} />}
          onDecide={() => undefined}
          onDismiss={() => undefined}
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = { title: 'Approval/ApprovalActivitySection (native)', tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Playground = { render: () => <SheetTarget approvals={[humanCard, askCard, approvedCard]} /> };
export const PlaygroundDark = {
  render: () => <SheetTarget approvals={[humanCard, askCard, approvedCard]} scheme="dark" />,
};
/** Only the exact request that finished readback offers spoken answers. */
export const AskWithVoice = { render: () => <SheetTarget approvals={[askCard]} armedCard={askCard} /> };
/** Before readback completes, or after expiry, the same request stays actionable in the app. */
export const ReadbackAppOnly = { render: () => <SheetTarget approvals={[askCard]} /> };
export const RevisedAppOnly = {
  render: () => (
    <SheetTarget
      approvals={[{ ...askCard, revision: 2, title: 'Send the revised project update?' }]}
      armedCard={askCard}
    />
  ),
};
export const MultiplePendingAppOnly = {
  render: () => <SheetTarget approvals={[askCard, humanCard]} armedCard={askCard} />,
};
export const ApprovedWaiting = { render: () => <SheetTarget approvals={[approvedCard]} /> };
export const SessionGone = { render: () => <SheetTarget approvals={[goneCard]} /> };
export const AnswerRefused = {
  render: () => (
    <SheetTarget approvals={[humanCard]} error="This approval already changed. Its card shows where it is now." />
  ),
};
export const LongAction = { render: () => <SheetTarget approvals={[longCard]} /> };

const longPlanCard: ApprovalCardWire = {
  ...humanCard,
  operation: { kind: 'tool', name: 'complete_plan' },
  source: 'Plan',
  title: 'Implement this saved plan?',
  summary: 'Approve to implement this exact revision. Reject to keep planning.',
  details: [{ label: 'Plan file', value: 'approval-review.md' }],
  content: Array.from({ length: 185 }, (_, index) => `${index + 1}. Verify the approval flow.`).join('\n'),
};
const markdownPlanCard: ApprovalCardWire = {
  ...longPlanCard,
  content: [
    '# One working request first',
    'Ship **one** request end to end before adding more. Every step starts by re-checking the lines it cites.',
    '## Steps',
    '1. Read `planServerSession`\n2. Send one request\n3. Verify the reply',
    '## Definition of Done',
    '- The request completes\n- The tests pass',
    '| Check | Owner |\n| --- | --- |\n| Typecheck | Dev |',
    '```sh\npnpm test\n```',
    '<!-- A comment Markdown does not draw -->',
  ].join('\n\n'),
};
export const AttentionRow = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <ApprovalAttentionRow title="Implement this saved plan?" onPress={() => undefined} />
      </PoNativeProvider>
    );
  },
};
export const MarkdownPlan = { render: () => <SingleCardTarget card={markdownPlanCard} scheme="dark" review /> };
export const LongPlan = { render: () => <SheetTarget approvals={[longPlanCard]} /> };
export const LongPlanDark = { render: () => <SheetTarget approvals={[longPlanCard]} scheme="dark" /> };
export const Running = { render: () => <SheetTarget approvals={[runningCard]} /> };
export const Interrupted = { render: () => <SheetTarget approvals={[interruptedCard]} /> };
/** Browser text a form rule flagged: the exact text to approve, whitespace kept, and a title that names no content. */
export const BrowserText = { render: () => <SheetTarget approvals={[browserTextCard]} /> };
export const BrowserTextDark = { render: () => <SheetTarget approvals={[browserTextCard]} scheme="dark" /> };
export const BrowserTextReviewerUnavailable = {
  render: () => <SheetTarget approvals={[browserTextUnavailableCard]} />,
};
/** A long post stays whole inside the review sheet. */
export const BrowserLongText = { render: () => <SingleCardTarget card={browserLongTextCard} review /> };
/** After tapping Deny: optional feedback, then Confirm denial or Cancel. */
export const DenyWithFeedback = { render: () => <SingleCardTarget card={browserTextCard} /> };
export const DenyWithFeedbackDark = { render: () => <SingleCardTarget card={browserTextCard} scheme="dark" /> };
export const BrowserTextWithContext = { render: () => <SingleCardTarget card={browserTextCard} showContext /> };
export const BrowserTextWithContextDark = {
  render: () => <SingleCardTarget card={browserTextCard} showContext scheme="dark" />,
};

const styles = StyleSheet.create((theme) => ({
  screenshot: { width: '100%', aspectRatio: 1.6 },
  screen: { padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));

export const BrowserTextArtifactOpened = {
  render: () => <SingleCardTarget card={browserTextCard} showContext />,
};
export const BrowserTextArtifactOpenedDark = {
  render: () => <SingleCardTarget card={browserTextCard} showContext scheme="dark" />,
};

/** Render the same request as web with the shared native sheet and pinned safe-area footer. */
function CalendarApprovalTarget({
  start = 'card',
  scheme = 'light',
}: {
  start?: CalendarApprovalStoryState;
  scheme?: 'light' | 'dark';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [card, setCard] = useState<ApprovalCardWire | undefined>(calendarApprovalCard);
  const { height } = useWindowDimensions();
  return (
    <PoNativeProvider>
      <View style={[calendarStyles.screen, { height }]}>
        <Text accessibilityRole="header" style={calendarStyles.title}>
          Activity
        </Text>
        {card ? (
          <ApprovalCard
            card={card}
            onDismiss={() => undefined}
            {...(start === 'review' ? { startExpanded: true } : {})}
            {...(start === 'reject' || start === 'error'
              ? { startRejecting: calendarApprovalFixture.exampleFeedback }
              : {})}
            {...(start === 'error'
              ? { startError: 'Po couldn’t confirm the rejection. Try again. Your feedback is still here.' }
              : {})}
            onDecide={(current, decision) =>
              setCard(decision === 'approve' ? { ...current, state: 'approved' } : undefined)
            }
          />
        ) : (
          <Text accessibilityLiveRegion="polite" style={calendarStyles.meta}>
            Not scheduled.
          </Text>
        )}
      </View>
    </PoNativeProvider>
  );
}

const calendarStyles = StyleSheet.create((theme) => ({
  screen: {
    padding: theme.spacing(4),
    gap: theme.spacing(3),
    backgroundColor: theme.colors.rail,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));

export const CalendarApproval = { render: () => <CalendarApprovalTarget /> };
export const CalendarApprovalDark = { render: () => <CalendarApprovalTarget scheme="dark" /> };
export const CalendarReview = { render: () => <CalendarApprovalTarget start="review" /> };
export const CalendarReviewDark = { render: () => <CalendarApprovalTarget start="review" scheme="dark" /> };
export const CalendarRejection = { render: () => <CalendarApprovalTarget start="reject" /> };
export const CalendarRejectionDark = { render: () => <CalendarApprovalTarget start="reject" scheme="dark" /> };
export const CalendarRejectionError = { render: () => <CalendarApprovalTarget start="error" /> };

/** The approved journey inside a session: this session's two requests, all evidence in the card. */
export const WorkflowRepair = { render: () => <SheetTarget approvals={[workflowRepairCard, mcpDeleteCard]} /> };
export const WorkflowRepairDark = {
  render: () => <SheetTarget approvals={[workflowRepairCard, mcpDeleteCard]} scheme="dark" />,
};
export const WorkflowRepairRejecting = { render: () => <SingleCardTarget card={workflowRepairCard} /> };

/** Workspace extension layer approval with verified local-package lint evidence. */
export const ExtensionApproval = { render: () => <SheetTarget approvals={[extensionApprovalCard]} /> };
export const ExtensionApprovalDark = {
  render: () => <SheetTarget approvals={[extensionApprovalCard]} scheme="dark" />,
};

const escalationDecisionCard: ApprovalCardWire = {
  id: 'req-escalation-1',
  toolCallId: 'escalation-call-1',
  revision: 1,
  state: 'pending',
  requirement: 'human',
  operation: { kind: 'escalation', name: 'approval.escalate' },
  source: 'Escalation',
  title: 'Rotate production signing key before release',
  summary: 'Delegation authority requested an owner decision before coordinating key rotation.',
  details: [
    { label: 'Target', value: 'release/signing-key-2026' },
    { label: 'Risk', value: 'High: active release pipelines pause for 2 minutes during cutover.' },
    { label: 'Recommendation', value: 'Approve after confirming no deploys are in flight.' },
  ],
  artifacts: [{ path: 'evidence/key-rotation-plan.md', label: 'key-rotation-plan.md' }],
  pinnedEvidenceCount: 1,
  canDecide: true,
};

const viewOnlyCard: ApprovalCardWire = {
  ...escalationDecisionCard,
  id: 'req-view-only-1',
  canDecide: false,
};

const ownerFallbackCard: ApprovalCardWire = {
  ...humanCard,
  id: 'req-owner-fallback-1',
  title: 'Owner review required',
  summary: 'Open the originating session to inspect restricted evidence.',
  content: undefined,
  artifacts: undefined,
  canDecide: true,
};

const grantApprovedCard: ApprovalCardWire = {
  ...browserTextCard,
  id: 'req-grant-approved-1',
  operation: { kind: 'grant', name: 'browser.click' },
  title: 'Submit comment',
  state: 'approved',
};

const grantMintingCard: ApprovalCardWire = {
  ...browserTextCard,
  id: 'req-grant-minting-1',
  operation: { kind: 'grant', name: 'browser.click' },
  title: 'Submit comment (minting)',
  state: 'running',
};

export const EscalationDecisionOnly = { render: () => <SheetTarget approvals={[escalationDecisionCard]} /> };
export const ViewOnly = { render: () => <SheetTarget approvals={[viewOnlyCard]} /> };
export const OwnerFallbackNoLeak = { render: () => <SheetTarget approvals={[ownerFallbackCard]} /> };
export const GrantStates = { render: () => <SheetTarget approvals={[grantApprovedCard, grantMintingCard]} /> };

export const Objective = { tags: ['!mockup'], render: () => <SingleCardTarget card={objectiveProposal} review /> };
export const ObjectiveDark = {
  tags: ['!mockup'],
  render: () => <SingleCardTarget card={objectiveProposal} review scheme="dark" />,
};
export const ObjectiveFeedback = { tags: ['!mockup'], render: () => <SingleCardTarget card={objectiveProposal} /> };
export const ObjectivePending = { tags: ['!mockup'], render: () => <SheetTarget approvals={[objectiveProposal]} /> };
export const ObjectiveInterrupted = {
  tags: ['!mockup'],
  render: () => <SheetTarget approvals={[interruptedObjective]} />,
};
const attentionCard: ApprovalCardWire = {
  ...askCard,
  requirement: 'human',
  title: 'Send the Kiama itinerary to Mira?',
  summary: 'Mira will get one email at mira@example.com. Your chat stays private.',
  details: [{ label: 'Saturday in Kiama', value: 'Meet at Central at 8:00 am. We’ll be back by 5:30 pm.' }],
};
export const ApprovalPromptLight = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="light" attention="prompt" />,
};
export const ApprovalPromptDark = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="dark" attention="prompt" />,
};
export const DeferredApprovalLight = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="light" attention="deferred" />,
};
export const DeferredApprovalDark = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="dark" attention="deferred" />,
};
export const OfflineApprovalLight = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="light" attention="prompt" offline />,
};
export const OfflineApprovalDark = {
  render: () => <SheetTarget approvals={[attentionCard]} scheme="dark" attention="prompt" offline />,
};

// Step 6 target stories (Gate A). Presentational compositions from shared native components only; the
// production card is untouched until the targets are approved.

interface TargetFile {
  readonly label: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly kind: 'image' | 'text';
}

interface TargetRequest {
  readonly id: string;
  readonly source: string;
  readonly title: string;
  readonly summary: string;
  readonly details: NonNullable<ApprovalCardWire['details']>;
  readonly report?: { readonly label: string; readonly sizeBytes: number };
  readonly files?: readonly TargetFile[];
  readonly folder?: string;
}

const releaseRequest: TargetRequest = {
  id: 'target-release',
  source: 'Release',
  title: 'Publish release v1.3 to the stable channel?',
  summary: 'The assistant finished the checks. Approve to publish, or reject to keep it in staging.',
  details: [
    { label: 'target_channel', value: 'stable' },
    { label: 'buildNumber', value: '1.3.0 (412)' },
    { label: 'Agent evidence: test_run', value: '1,284 passed, 0 failed' },
  ],
  files: [
    { label: 'Changelog', path: 'approvals/release-v1-3/changelog.md', sizeBytes: 6_420, kind: 'text' },
    { label: 'Smoke test screenshot', path: 'approvals/release-v1-3/smoke.png', sizeBytes: 184_320, kind: 'image' },
  ],
  folder: 'approvals/release-v1-3',
};

const reportRequest: TargetRequest = {
  ...releaseRequest,
  id: 'target-report',
  report: { label: 'Release readiness report', sizeBytes: 48_200 },
};

const escalationRequest: TargetRequest = {
  id: 'target-escalation',
  source: 'Escalation',
  title: 'Rotate the production signing key before release?',
  summary: 'Release pipelines pause for about 2 minutes during cutover.',
  details: [
    { label: 'target', value: 'release/signing-key-2026' },
    { label: 'Agent evidence: deploys_in_flight', value: 'None' },
  ],
};

function TargetFrame({ scheme = 'light', children }: { scheme?: 'light' | 'dark'; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const { height } = useWindowDimensions();
  return (
    <PoNativeProvider>
      <View style={[target.screen, { minHeight: height }]}>
        <View style={target.column}>{children}</View>
      </View>
    </PoNativeProvider>
  );
}

function DetailRows({ details }: { details: NonNullable<ApprovalCardWire['details']> }) {
  return (
    <View style={target.details}>
      {details.map((detail) => (
        <View key={detail.label} style={target.detail}>
          <Text style={target.meta}>{formatDetailLabel(detail.label)}</Text>
          <Text style={target.body}>{detail.value}</Text>
        </View>
      ))}
    </View>
  );
}

function TargetCard({
  request,
  position,
  paused = false,
  disabled = false,
}: {
  request: TargetRequest;
  position?: { index: number; total: number };
  paused?: boolean;
  disabled?: boolean;
}) {
  const { request: own, assistant } = splitEvidenceDetails(request.details);
  const files = request.files ?? [];
  const fileCount = files.length === 1 ? '1 file' : `${files.length} files`;
  return (
    <Panel style={target.card}>
      <View style={target.row}>
        <Badge tone={request.source === 'Escalation' ? 'magenta' : 'neutral'}>{request.source}</Badge>
        {paused ? <StatusBadge tone="running">Assistant paused</StatusBadge> : null}
        {position && position.total > 1 ? (
          <Text style={[target.meta, target.push]}>
            {position.index} of {position.total}
          </Text>
        ) : null}
      </View>
      <Text accessibilityRole="header" style={target.title}>
        {request.title}
      </Text>
      <Text style={target.body}>{request.summary}</Text>
      {own.length > 0 ? <DetailRows details={own} /> : null}
      {assistant.length > 0 ? (
        <View style={target.group}>
          <SectionLabel>Added by the assistant</SectionLabel>
          <DetailRows details={assistant} />
        </View>
      ) : null}
      {request.report ? (
        <View style={target.report}>
          <View style={target.row}>
            <FileIcon color="hi" />
            <View style={target.grow}>
              <Text style={target.strong}>{request.report.label}</Text>
              <Text style={target.meta}>Saved when requested · {formatBytes(request.report.sizeBytes)}</Text>
            </View>
          </View>
          <View style={target.row}>
            <Button size="sm" variant="secondary">
              Open report
            </Button>
            <Button size="sm" variant="ghost">
              Preview
            </Button>
          </View>
        </View>
      ) : null}
      {files.length > 0 ? (
        <View style={target.group}>
          <View style={target.row}>
            <SectionLabel>Files to check</SectionLabel>
            <Text style={target.meta}>{fileCount}</Text>
            {request.folder ? (
              <Button size="xs" variant="ghost" style={target.push}>
                Open folder
              </Button>
            ) : null}
          </View>
          {files.map((file) => (
            <View key={file.path} style={target.fileRow}>
              {file.kind === 'image' ? <ImageIcon color="dim" /> : <FileIcon color="dim" />}
              <Text style={[target.body, target.grow]} numberOfLines={1}>
                {file.label}
              </Text>
              <Text style={target.meta}>{formatBytes(file.sizeBytes)}</Text>
              <KebabIcon color="dim" accessibilityLabel={`More for ${file.label}`} />
            </View>
          ))}
        </View>
      ) : null}
      <View style={target.actions}>
        <Button size="md" variant="primary" disabled={disabled}>
          Approve
        </Button>
        <Button size="md" variant="danger-outline" disabled={disabled}>
          Reject
        </Button>
        <Button size="md" variant="ghost" disabled={disabled}>
          Later
        </Button>
      </View>
    </Panel>
  );
}

function ActivityHeading() {
  return <SectionLabel>Approvals</SectionLabel>;
}

export const SingleRequest = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <TargetCard request={releaseRequest} position={{ index: 1, total: 1 }} />
    </TargetFrame>
  ),
};
export const WithHtmlReport = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <TargetCard request={reportRequest} />
    </TargetFrame>
  ),
};
export const WithHtmlReportDark = {
  render: () => (
    <TargetFrame scheme="dark">
      <ActivityHeading />
      <TargetCard request={reportRequest} />
    </TargetFrame>
  ),
};
/** An escalation keeps the same Approve, Reject, Later order as every other request. */
export const EscalationOrder = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <TargetCard request={escalationRequest} position={{ index: 1, total: 2 }} />
    </TargetFrame>
  ),
};
export const ComposerPaused = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <TargetCard request={releaseRequest} paused />
      <InfoStrip message="The assistant is waiting for your decision. You can still type a message." />
      <Input placeholder="Message the assistant" accessibilityLabel="Message the assistant" />
    </TargetFrame>
  ),
};
export const OfflineInline = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <EmptyState
        size="inline"
        tone="error"
        title="Po could not load approval requests."
        description="Reconnect to try again."
      />
      <TargetCard request={releaseRequest} disabled />
    </TargetFrame>
  ),
};
export const RefreshFailedInline = {
  render: () => (
    <TargetFrame>
      <ActivityHeading />
      <EmptyState
        size="inline"
        tone="error"
        title="Po could not refresh approval requests."
        action={{ label: 'Try again', onAction: () => undefined }}
      />
      <TargetCard request={releaseRequest} />
    </TargetFrame>
  ),
};

const target = StyleSheet.create((theme) => ({
  screen: { flex: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg, alignItems: 'center' },
  column: { width: '100%', maxWidth: 560, gap: theme.spacing(3) },
  card: { padding: theme.spacing(4), gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), flexWrap: 'wrap' },
  push: { marginLeft: 'auto' },
  grow: { flex: 1 },
  group: { gap: theme.spacing(2) },
  details: { gap: theme.spacing(2) },
  detail: { gap: theme.spacing(0.5) },
  report: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(2),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  actions: { flexDirection: 'row', gap: theme.spacing(2), flexWrap: 'wrap' },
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

export const LivePrivate = {
  tags: ['!mockup'],
  render: () => <SingleCardTarget card={desktopCard} review privatePreview />,
};
export const LiveUnavailable = { tags: ['!mockup'], render: () => <SingleCardTarget card={desktopCard} review /> };
