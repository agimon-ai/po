import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import {
  Badge,
  Button,
  EmptyState,
  ExternalLinkIcon,
  FileIcon,
  FilePreview,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  Kbd,
  KebabIcon,
  PauseIcon,
  ShieldIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import {
  formatBytes,
  formatDetailLabel,
  pinIndexForArtifact,
  pinnedReportRef,
  splitEvidenceDetails,
} from '../_lib/approvalActivityModel';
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
  longCard,
  runningCard,
  pileFixtures,
  workflowRepairCard,
  mcpDeleteCard,
  escalationCard,
  reportCard,
} from '../_lib/approvalFixtures';
import { ApprovalActivitySection, ApprovalCard } from './ApprovalActivitySection';

/** The dock column at its usual width, with answers resolving locally so the states can be tried. */
function DockTarget({
  approvals,
  compacting = false,
  scheme = 'light',
  armedCard,
  error,
  attention,
  offline,
}: {
  approvals: readonly ApprovalCardWire[];
  compacting?: boolean;
  scheme?: 'light' | 'dark';
  armedCard?: Pick<ApprovalCardWire, 'id' | 'revision'>;
  error?: string;
  attention?: 'prompt' | 'deferred';
  offline?: boolean;
}) {
  const [cards, setCards] = useState(approvals);
  const [transient, setTransient] = useState(attention === 'prompt');
  const [feedback, setFeedback] = useState('');
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="min-h-screen w-screen bg-po-bg p-3 font-sans text-po-text sm:p-6"
    >
      <div className="w-full max-w-sm rounded-md border border-po-border bg-po-rail p-2">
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
          compacting={compacting}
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
      </div>
    </div>
  );
}

const reviewArtifacts = [
  { label: 'Visible area screenshot', path: 'visible-area.png' },
  { label: 'Full-page screenshot', path: 'full-page.png' },
];

function ScreenshotFixture({ path }: { path: string }) {
  return (
    <FilePreview
      path={path}
      source="Artifact"
      preview={{ path, content: '', mimeType: 'image/png' }}
      media={<img className="mx-auto w-full" alt="Example page screenshot" src={approvalScreenshotFixture} />}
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
  opened = false,
}: {
  card: ApprovalCardWire;
  scheme?: 'light' | 'dark';
  privatePreview?: boolean;
  showContext?: boolean;
  review?: boolean;
  opened?: boolean;
}) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!;
        applyTheme(theme, node);
        applyTheme(theme, node.ownerDocument.documentElement);
      }}
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <div className="w-96 rounded-md border border-po-border bg-po-rail p-2">
        <ApprovalCard
          liveSource={privatePreview ? desktopSource : undefined}
          card={showContext ? { ...card, artifacts: reviewArtifacts } : card}
          {...(review ? { startExpanded: true } : { startRejecting: '' })}
          renderArtifact={(path) => <ScreenshotFixture path={path} />}
          {...(opened ? { startArtifactPath: reviewArtifacts[0]!.path } : {})}
          onDecide={() => undefined}
          onDismiss={() => undefined}
        />
      </div>
    </div>
  );
}

const meta = { title: 'Approval/ApprovalActivitySection', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const Playground = { render: () => <DockTarget approvals={[humanCard, askCard, approvedCard]} /> };
/** 27 requests: one at a time; the count opens the full list and answering brings the next into view. */
export const Pile = { render: () => <DockTarget approvals={pileFixtures.map(({ card }) => card)} /> };
export const PileDark = {
  render: () => <DockTarget approvals={pileFixtures.map(({ card }) => card)} scheme="dark" />,
};
export const PlaygroundDark = {
  render: () => <DockTarget approvals={[humanCard, askCard, approvedCard]} scheme="dark" />,
};
export const OneRequest = { render: () => <DockTarget approvals={[humanCard]} /> };
/** Only the exact request that finished readback offers spoken answers. */
export const AskWithVoice = { render: () => <DockTarget approvals={[askCard]} armedCard={askCard} /> };
/** Before readback completes, or after expiry, the same request stays actionable in the app. */
export const ReadbackAppOnly = { render: () => <DockTarget approvals={[askCard]} /> };
export const RevisedAppOnly = {
  render: () => (
    <DockTarget
      approvals={[{ ...askCard, revision: 2, title: 'Send the revised project update?' }]}
      armedCard={askCard}
    />
  ),
};
export const MultiplePendingAppOnly = {
  render: () => <DockTarget approvals={[askCard, humanCard]} armedCard={askCard} />,
};
export const ApprovedWaiting = { render: () => <DockTarget approvals={[approvedCard]} /> };
export const SessionGone = { render: () => <DockTarget approvals={[goneCard]} /> };
export const AnswerRefused = {
  render: () => (
    <DockTarget approvals={[humanCard]} error="This approval already changed. Its card shows where it is now." />
  ),
};
export const LongAction = { render: () => <DockTarget approvals={[longCard]} /> };
export const LongDetailValue = {
  render: () => (
    <DockTarget
      approvals={[
        {
          ...askCard,
          title: 'Create a mailbox?',
          summary: 'Po will create a mailbox for the organization.',
          details: [
            { label: 'Organization', value: 'Example (01EXAMPLE23456789ABCDEFGHIJKLMNOPQRSTUVWXYZ)' },
            { label: 'Domain', value: 'example.com' },
          ],
        },
      ]}
      scheme="dark"
    />
  ),
};
const runningPlan: ApprovalCardWire = {
  ...humanCard,
  state: 'running',
  operation: { kind: 'tool', name: 'complete_plan' },
  source: 'Plan',
  title: 'Implement this saved plan?',
  summary: 'Approve to implement.',
  content: 'Review this plan.',
};
export const PlanReviewDark = {
  render: () => (
    <DockTarget
      approvals={[
        {
          ...runningPlan,
          state: 'pending',
          details: [{ label: 'Plan file', value: 'weekly-check-in.md' }],
          content: '1. Add a weekly check-in.\n2. Include open questions.\n3. Verify the Monday schedule.',
        },
      ]}
      attention="prompt"
      scheme="dark"
    />
  ),
};
export const PlanPreparingDark = { render: () => <DockTarget approvals={[runningPlan]} scheme="dark" /> };
export const PlanCompactingDark = { render: () => <DockTarget approvals={[runningPlan]} scheme="dark" compacting /> };
export const Running = { render: () => <DockTarget approvals={[runningCard]} /> };
export const Interrupted = { render: () => <DockTarget approvals={[interruptedCard]} /> };
/** Browser text a form rule flagged: the exact text to approve, whitespace kept, and a title that names no content. */
export const BrowserText = { render: () => <DockTarget approvals={[browserTextCard]} /> };
export const BrowserTextDark = { render: () => <DockTarget approvals={[browserTextCard]} scheme="dark" /> };
export const BrowserTextReviewerUnavailable = {
  render: () => <DockTarget approvals={[browserTextUnavailableCard]} />,
};
/** A long post opened in place: every line inside the card. */
export const BrowserLongText = { render: () => <SingleCardTarget card={browserLongTextCard} review /> };
/** After Reject: optional feedback in the card, then Send rejection or Back. */
export const DenyWithFeedback = { render: () => <SingleCardTarget card={browserTextCard} /> };
export const DenyWithFeedbackDark = { render: () => <SingleCardTarget card={browserTextCard} scheme="dark" /> };
export const BrowserTextWithContext = { render: () => <SingleCardTarget card={browserTextCard} showContext /> };
export const BrowserTextWithContextDark = {
  render: () => <SingleCardTarget card={browserTextCard} showContext scheme="dark" />,
};

export const BrowserTextArtifactOpened = {
  render: () => <SingleCardTarget card={browserTextCard} showContext opened />,
};
export const BrowserTextArtifactOpenedDark = {
  render: () => <SingleCardTarget card={browserTextCard} showContext opened scheme="dark" />,
};

/** Calendar target only: decisions update the preview, never Calendar or the approval queue. */
function CalendarApprovalTarget({
  start = 'card',
  scheme = 'light',
}: {
  start?: CalendarApprovalStoryState;
  scheme?: 'light' | 'dark';
}) {
  const [card, setCard] = useState<ApprovalCardWire | undefined>(calendarApprovalCard);
  return (
    <div
      ref={(node) => {
        if (node)
          applyTheme(
            builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!,
            node.ownerDocument.documentElement,
          );
      }}
      className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text sm:p-6"
    >
      <section
        aria-label="Approval"
        className="flex w-full max-w-sm flex-col gap-2 rounded-lg border border-po-border bg-po-rail p-3"
      >
        <h2 className="text-lg font-semibold text-po-hi">Approval</h2>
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
          <p role="status" className="text-sm text-po-dim">
            Not scheduled.
          </p>
        )}
      </section>
    </div>
  );
}

export const CalendarApproval = { render: () => <CalendarApprovalTarget /> };
export const CalendarApprovalDark = { render: () => <CalendarApprovalTarget scheme="dark" /> };
export const CalendarReview = { render: () => <CalendarApprovalTarget start="review" /> };
export const CalendarReviewDark = { render: () => <CalendarApprovalTarget start="review" scheme="dark" /> };
export const CalendarRejection = { render: () => <CalendarApprovalTarget start="reject" /> };
export const CalendarRejectionDark = { render: () => <CalendarApprovalTarget start="reject" scheme="dark" /> };
export const CalendarRejectionError = { render: () => <CalendarApprovalTarget start="error" /> };

/** The approved journey inside a session: this session's two requests, all evidence in the card. */
export const WorkflowRepair = { render: () => <DockTarget approvals={[workflowRepairCard, mcpDeleteCard]} /> };
export const WorkflowRepairDark = {
  render: () => <DockTarget approvals={[workflowRepairCard, mcpDeleteCard]} scheme="dark" />,
};
export const WorkflowRepairExpanded = { render: () => <SingleCardTarget card={workflowRepairCard} review /> };
export const WorkflowRepairRejecting = { render: () => <SingleCardTarget card={workflowRepairCard} /> };

/** Workspace extension layer approval with verified local-package lint evidence. */
export const ExtensionApproval = { render: () => <DockTarget approvals={[extensionApprovalCard]} /> };
export const ExtensionApprovalDark = { render: () => <DockTarget approvals={[extensionApprovalCard]} scheme="dark" /> };

export const FullWidthActivity = {
  render: () => (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme('po-nord-dark')!, node);
      }}
      className="min-h-screen w-screen bg-po-rail p-2 font-sans text-po-text"
    >
      <section
        aria-label="Approval"
        className="flex min-w-0 flex-col gap-2 rounded-lg border border-po-border-soft p-4"
      >
        <header className="flex items-center gap-3">
          <ShieldIcon aria-hidden className="size-5 shrink-0 text-po-yellow" />
          <h2 className="min-w-0 flex-1 text-base font-semibold text-po-hi">Approval</h2>
          <Kbd className="bg-po-bg">g a</Kbd>
        </header>
        <ApprovalActivitySection
          approvals={[calendarApprovalCard]}
          onDecide={() => undefined}
          onDismiss={() => undefined}
        />
      </section>
    </div>
  ),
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

export const EscalationDecisionOnly = { render: () => <DockTarget approvals={[escalationDecisionCard]} /> };
export const ViewOnly = { render: () => <DockTarget approvals={[viewOnlyCard]} /> };
export const OwnerFallbackNoLeak = { render: () => <DockTarget approvals={[ownerFallbackCard]} /> };
export const GrantStates = { render: () => <DockTarget approvals={[grantApprovedCard, grantMintingCard]} /> };
const attentionCard: ApprovalCardWire = {
  ...calendarApprovalCard,
  title: 'Add a reminder to your calendar?',
  summary: 'Personal calendar · No guests',
  details: [{ label: 'Schedule', value: 'Check train times · Friday at 6 pm' }],
  content: undefined,
};
function ConversationPlacement({ initialSide }: { initialSide: boolean }) {
  const [side, setSide] = useState(initialSide);
  const [cards, setCards] = useState([attentionCard]);
  const request = cards.length > 0 && (
    <div className="rounded-xl border border-po-border bg-po-panel p-2">
      <div className="flex items-center justify-between px-2 pb-1">
        <strong>Approval needed</strong>
        <Button variant="ghost" onClick={() => setSide(!side)}>
          {side ? 'Show in conversation' : 'Minimize to Activity'}
        </Button>
      </div>
      <div className={side ? '' : 'max-h-[32dvh] overflow-y-auto'}>
        <ApprovalActivitySection
          approvals={cards}
          onDecide={(_, decision) => setCards(decision === 'approve' ? [{ ...attentionCard, state: 'approved' }] : [])}
          onDismiss={() => setCards([])}
        />
      </div>
    </div>
  );
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme('po-nord-dark')!, node);
      }}
      className="flex h-dvh w-screen bg-po-bg font-sans text-sm text-po-text"
    >
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-6 border-b border-po-border bg-po-panel px-6 py-3">
          <strong>Weekend plans</strong>
          <Badge>Conversation</Badge>
          <div className="ml-auto">
            <Button variant="ghost" onClick={() => setSide(!side)}>
              Activity
            </Button>
          </div>
        </header>
        <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-4 p-5">
          <article className="min-h-0 flex-1 overflow-y-auto leading-relaxed">
            <p className="ml-auto w-fit rounded-xl bg-po-panel p-4">Help me plan the train trip on Saturday.</p>
            <p className="mt-5 font-semibold">Po</p>
            <p>
              The 8:15 train gives you 25 minutes to change at Central. Check the timetable on Friday for trackwork.
            </p>
            <p className="mt-6 ml-auto w-fit rounded-xl bg-po-panel p-4">
              Remind me on Friday at 6 pm to check train times.
            </p>
            <p className="mt-5 font-semibold">Po</p>
            <p>I can add that reminder to your personal calendar. No one else will be invited.</p>
          </article>
          {!side && request}
          <div className="rounded-xl border border-po-border bg-po-panel p-4">
            <textarea aria-label="Message" placeholder="Message Po" className="w-full resize-none bg-transparent" />
            <div className="flex items-center justify-between">
              Assistant<Button disabled>Send</Button>
            </div>
          </div>
        </div>
      </main>
      {side && (
        <aside className="w-96 overflow-y-auto border-l border-po-border bg-po-rail p-4">
          <div className="flex items-center justify-between pb-4">
            <strong>Activity</strong>
            <Button variant="ghost" onClick={() => setSide(false)}>
              Close
            </Button>
          </div>
          {request}
          {['Tasks', 'Agents', 'Browser', 'Git'].map((name) => (
            <div key={name} className="mt-4 rounded-xl border border-po-border p-4 font-semibold">
              {name}
            </div>
          ))}
        </aside>
      )}
    </div>
  );
}

export const ConversationApproval = { render: () => <ConversationPlacement initialSide={false} /> };
export const ActivityApproval = { render: () => <ConversationPlacement initialSide /> };

export const ApprovalPromptLight = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="light" attention="prompt" />,
};
export const ApprovalPromptDark = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="dark" attention="prompt" />,
};
export const DeferredApprovalLight = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="light" attention="deferred" />,
};
export const DeferredApprovalDark = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="dark" attention="deferred" />,
};
export const OfflineApprovalLight = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="light" attention="prompt" offline />,
};
export const OfflineApprovalDark = {
  render: () => <DockTarget approvals={[attentionCard]} scheme="dark" attention="prompt" offline />,
};

/* Target compositions for the approval UX refinement (Gate A). They draw the agreed layout from shared parts and
 * Step 5 helpers only; production components change after the targets are approved. */

function TargetFrame({ scheme = 'light', children }: { scheme?: 'light' | 'dark'; children: ReactNode }) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!;
        applyTheme(theme, node);
        applyTheme(theme, node.ownerDocument.documentElement);
      }}
      className="min-h-screen w-screen bg-po-bg p-3 font-sans text-po-text sm:p-6"
    >
      <div className="flex w-full max-w-md flex-col gap-2 rounded-md border border-po-border bg-po-rail p-2">
        {children}
      </div>
    </div>
  );
}

function kindIcon(path: string) {
  if (/\.(png|jpe?g|gif|webp|svg)$/iu.test(path)) return <ImageIcon aria-hidden className="size-4 shrink-0" />;
  if (/\.html?$/iu.test(path)) return <GlobeIcon aria-hidden className="size-4 shrink-0" />;
  return <FileIcon aria-hidden className="size-4 shrink-0" />;
}

/** Approve, Reject, Later: the one order everywhere, right-aligned when roomy, stacked full width when narrow. */
function TargetActions({ later = 'Later' }: { later?: string }) {
  return (
    <div className="flex flex-col gap-2 @sm:flex-row @sm:justify-end">
      <Button variant="primary" className="min-h-11">
        Approve
      </Button>
      <Button variant="outline" className="min-h-11">
        Reject
      </Button>
      <Button variant="ghost" className="min-h-11">
        {later}
      </Button>
    </div>
  );
}

function TargetReport({ card }: { card: ApprovalCardWire }) {
  const pin = pinnedReportRef(card);
  if (!card.report) return null;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-po-border p-3" role="group" aria-label="Report">
      <div className="flex items-start gap-2">
        <GlobeIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-blue" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-semibold break-words text-po-hi">{card.report.label}</span>
          <span className="text-sm text-po-dim">
            {pin ? formatBytes(pin.sizeBytes) + ' · ' : ''}Saved when requested
          </span>
        </div>
        <Badge tone="blue" size="xs">
          Report
        </Badge>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" className="min-h-11">
          <ExternalLinkIcon aria-hidden className="size-4" />
          Open report
        </Button>
        <Button size="sm" variant="ghost" className="min-h-11">
          Preview
        </Button>
      </div>
    </div>
  );
}

function TargetFiles({ card }: { card: ApprovalCardWire }) {
  const items = card.artifacts ?? [];
  if (!items.length) return null;
  const count = card.pinnedArtifacts?.length ?? items.length;
  return (
    <div className="flex flex-col gap-1" role="group" aria-label="Files to check">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-po-hi">Files to check</h4>
        <span className="text-sm text-po-dim">
          {count} pinned {count === 1 ? 'snapshot' : 'snapshots'}
        </span>
      </div>
      <ul className="flex flex-col divide-y divide-po-border-soft rounded-md border border-po-border">
        {items.map((item) => {
          const pin = card.pinnedArtifacts?.find((ref) => ref.pinIndex === pinIndexForArtifact(card, item.path));
          return (
            <li key={item.path} className="flex min-h-11 items-center gap-2 px-3 text-po-dim">
              {kindIcon(item.path)}
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-po-text">{item.label}</span>
              {pin ? <span className="shrink-0 text-sm">{formatBytes(pin.sizeBytes)}</span> : null}
              <Button size="icon-md" variant="ghost" aria-label={`More for ${item.label}`}>
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </li>
          );
        })}
      </ul>
      {card.artifactFolder && !card.sessionGone ? (
        <Button size="sm" variant="ghost" className="min-h-11 self-start text-po-green">
          <FolderIcon aria-hidden className="size-4" />
          Open folder
        </Button>
      ) : null}
    </div>
  );
}

function TargetCard({ card, later, pausedCue }: { card: ApprovalCardWire; later?: string; pausedCue?: ReactNode }) {
  const { request, assistant } = splitEvidenceDetails(card.details ?? []);
  const pending = card.state === 'pending';
  return (
    <article className="@container flex flex-col gap-4 rounded-md border border-po-border bg-po-panel p-4">
      <div className="flex flex-col gap-0.5">
        <p role="status" className={`text-sm font-medium ${pending ? 'text-po-magenta' : 'text-po-dim'}`}>
          {pending ? 'Waiting for you' : 'Approved'}
        </p>
        <h3 className="text-base font-semibold break-words text-po-hi">{card.title}</h3>
        <p className="text-sm break-words text-po-text">{card.summary}</p>
      </div>
      {request.length ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          {request.map((detail) => (
            <div key={detail.label} className="contents">
              <dt className="text-po-dim">{formatDetailLabel(detail.label)}</dt>
              <dd className="wrap-anywhere text-po-hi">{detail.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {assistant.length ? (
        <div className="flex flex-col gap-1">
          <h4 className="text-sm font-semibold text-po-hi">Added by the assistant</h4>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {assistant.map((detail) => (
              <div key={detail.label} className="contents">
                <dt className="text-po-dim">{formatDetailLabel(detail.label)}</dt>
                <dd className="wrap-anywhere text-po-hi">{detail.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      {card.content ? (
        <div className="flex flex-col">
          <div className="relative">
            <pre className="max-h-36 overflow-hidden rounded-md border border-po-border bg-po-bg p-3 font-mono text-sm leading-relaxed break-words whitespace-pre-wrap text-po-hi">
              {card.content}
            </pre>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-px bottom-px h-12 rounded-b-md bg-linear-to-t from-po-bg to-transparent"
            />
          </div>
          <Button size="sm" variant="ghost" className="mt-1 min-h-11 self-start text-po-green">
            Show all
          </Button>
        </div>
      ) : null}
      <TargetReport card={card} />
      <TargetFiles card={card} />
      {pausedCue}
      {pending ? <TargetActions {...(later ? { later } : {})} /> : null}
    </article>
  );
}

/** One request: no stepper, structured rows, the uniform action order. */
export const SingleRequest = {
  render: () => (
    <TargetFrame>
      <TargetCard card={{ ...workflowRepairCard, report: undefined }} />
    </TargetFrame>
  ),
};
/** The report promoted to its own outlined card, then nine pinned files and Open folder. */
export const WithHtmlReport = {
  render: () => (
    <TargetFrame>
      <TargetCard card={reportCard} />
    </TargetFrame>
  ),
};
export const WithHtmlReportDark = {
  render: () => (
    <TargetFrame scheme="dark">
      <TargetCard card={reportCard} />
    </TargetFrame>
  ),
};
/** Escalation uses the same Approve, Reject order; owner-only, so no folder. */
export const EscalationOrder = {
  render: () => (
    <TargetFrame>
      <TargetCard card={escalationCard} later="Review later" />
    </TargetFrame>
  ),
};
/** Composer prompt while the person reads: the live pause cue and a compact Open report. */
export const ComposerPaused = {
  render: () => (
    <TargetFrame>
      <article className="@container flex flex-col gap-3 rounded-xl border border-po-border bg-po-panel p-4">
        <div className="flex flex-col gap-0.5">
          <p role="status" className="text-sm font-medium text-po-magenta">
            Waiting for you
          </p>
          <h3 className="text-base font-semibold text-po-hi">{reportCard.title}</h3>
          <p className="text-sm text-po-text">{reportCard.summary}</p>
        </div>
        <Button size="sm" variant="outline" className="min-h-11 self-start">
          <ExternalLinkIcon aria-hidden className="size-4" />
          Open report
        </Button>
        <p role="status" className="flex items-center gap-2 text-sm text-po-dim">
          <PauseIcon aria-hidden className="size-4 shrink-0" />
          Paused while you read
        </p>
        <TargetActions />
      </article>
    </TargetFrame>
  ),
};
/** Offline: a shared inline notice with Try again above the cached card. */
export const OfflineInline = {
  render: () => (
    <TargetFrame>
      <EmptyState
        size="compact"
        title="You are offline"
        description="This request stays as it was. Nothing changes without approval."
        action={{ label: 'Try again', onAction: () => undefined }}
      />
      <TargetCard card={reportCard} />
    </TargetFrame>
  ),
};
/** A failed refresh: the error tone notice with Try again; the card stays readable. */
export const RefreshFailedInline = {
  render: () => (
    <TargetFrame>
      <EmptyState
        size="compact"
        tone="error"
        title="Could not refresh approvals"
        description="Showing what Po last saw."
        action={{ label: 'Try again', onAction: () => undefined }}
      />
      <TargetCard card={escalationCard} />
    </TargetFrame>
  ),
};
function CollaborationDecisions({ held = false }: { held?: boolean }) {
  const [decision, setDecision] = useState('');
  const [paused, setPaused] = useState(held);
  const requests = [
    { ownerOnly: true, title: 'Change organization access' },
    {
      ownerOnly: false,
      title: 'Publish release notes',
      detail: 'Post release-notes.md to the Acme Cloud team channel.',
    },
  ];
  return (
    <main
      ref={(node) => {
        if (node) applyTheme(builtinTheme(held ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="min-h-screen bg-po-bg p-5 font-sans text-base text-po-text"
    >
      <section className="mx-auto max-w-2xl space-y-4">
        <h2 className="text-xl font-semibold">Release planning · Approvals</h2>
        {paused && (
          <aside className="space-y-2 rounded-xl border border-po-border bg-po-blue/10 p-4">
            <strong>Assistant is off</strong>
            <p>Decisions are saved. Approved work waits until the assistant is back on.</p>
            <Button variant="outline" onClick={() => setPaused(false)}>
              Turn on assistant
            </Button>
          </aside>
        )}
        {requests.map((request) => (
          <article key={request.title} className="space-y-3 rounded-xl border border-po-border bg-po-panel p-4">
            <div className="flex items-center gap-2">
              <ShieldIcon className="size-4" />
              {request.ownerOnly ? 'Needs org owner or admin' : 'Any interacting member'}
            </div>
            <h3 className="text-lg font-semibold">{request.title}</h3>
            <p>{request.detail ?? 'Only owners and admins can see the details and decide.'}</p>
            {!request.ownerOnly &&
              (decision ? (
                <p role="status" className="font-medium">
                  {decision}
                  {decision === 'Approved' && (paused ? ' · Waiting for assistant' : ' · Ready to continue')}
                </p>
              ) : (
                <div className="flex gap-2">
                  <Button variant="primary" onClick={() => setDecision('Approved')}>
                    Approve
                  </Button>
                  <Button variant="outline" onClick={() => setDecision('Denied')}>
                    Deny
                  </Button>
                </div>
              ))}
          </article>
        ))}
      </section>
    </main>
  );
}
export const OwnerOnlyVsOrdinaryApproval = { render: () => <CollaborationDecisions /> };
export const ApprovalHeldWhileAssistantOff = { render: () => <CollaborationDecisions held /> };

export const LivePrivate = {
  tags: ['!mockup'],
  render: () => <SingleCardTarget card={desktopCard} review privatePreview />,
};
export const LiveUnavailable = { tags: ['!mockup'], render: () => <SingleCardTarget card={desktopCard} review /> };
