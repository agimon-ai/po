import { useT } from '@agimon-ai/po-core/web';
import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/web';
import {
  ArrowRightIcon,
  Button,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  EmptyState,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type KeyboardEvent, type ReactNode, useId, useState } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import {
  approvalReview,
  mcpActionReview,
  approvalAuthorityLabel,
  waitingOnPerson,
  approvalStateLabel,
  isPlanApproval,
  planProgress,
  decisionFailure,
  pendingFirst,
  pinIndexForArtifact,
  staleDecisionProblem,
} from '../_lib/approvalActivityModel';
import { isComputerConsent } from '../_lib/approvalPresentation';
import { useLiveReview } from '../_lib/liveReview';
import { useApprovalVoiceHint } from '../_lib/useApprovalVoiceHint';
import {
  type ApprovalActivitySectionProps,
  type ApprovalQueueItem,
  type ApprovalQueueProps,
} from './ApprovalActivitySection.types';

/** The Approval group's body in the activity dock: this session's requests, one at a time. */
export function ApprovalActivitySection({
  liveSource,
  approvals,
  compacting = false,
  error,
  cardErrors,
  offline = false,
  snapshotError,
  onRetry,
  onStatusNotice,
  voice,
  renderArtifact,
  onDecide,
  handoff,
  onDismiss,
}: ApprovalActivitySectionProps) {
  const t = useT();
  const armed = useApprovalVoiceHint(approvals, handoff?.transient || offline || snapshotError ? undefined : voice);
  const [lastOutcome, setLastOutcome] = useState<string>();
  const handleStatusNotice = (note: string) => {
    setLastOutcome(note);
    onStatusNotice?.(note);
  };
  if (approvals.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        {snapshotError || offline ? (
          <EmptyState
            data-testid="activity-approvals-refresh-error"
            tone="error"
            size="inline"
            title={t('approval.ui.loadFailure', 'Po could not load approval requests.')}
            action={onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
          />
        ) : null}
        {lastOutcome ? (
          <p
            role="status"
            data-testid="approval-last-outcome"
            className="rounded-md bg-po-tint-green px-3 py-2 text-sm font-medium text-po-green"
          >
            {lastOutcome}
          </p>
        ) : null}
        {!offline && !snapshotError ? (
          <p data-testid="activity-summary-approval" className="px-1 text-sm text-po-dim">
            {t('approval.ui.empty', 'Nothing is waiting for your approval.')}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <ApprovalQueue
        handoff={handoff}
        compacting={compacting}
        testId={handoff?.transient ? 'composer-approval' : 'activity-approvals'}
        waitingLabel={t('approval.ui.waitingHere', 'waiting here')}
        items={approvals.map((card) => ({
          key: card.id,
          liveSource,
          ...(card === armed ? { voiceHint: t('approval.ui.voiceHint', 'Or say “approve” or “deny”.') } : {}),
          card,
          ...(cardErrors?.[card.id] ? { error: cardErrors[card.id] } : {}),
          ...(renderArtifact ? { renderArtifact } : {}),
        }))}
        {...(error ? { error } : {})}
        offline={offline}
        {...(snapshotError ? { snapshotError } : {})}
        {...(onRetry ? { onRetry } : {})}
        onStatusNotice={handleStatusNotice}
        onDecide={({ card }, decision, feedback, ...review) => onDecide(card, decision, feedback, ...review)}
        onDismiss={({ card }) => onDismiss(card)}
      />
    </div>
  );
}

/**
 * Home and the dock share this: one request at a time with everything needed to decide, the count as a jump
 * list, arrows and ← → to move. Answering one brings the next into view at the same position.
 */
export function ApprovalQueue<T extends ApprovalQueueItem>({
  items,
  waitingLabel,
  compacting = false,
  testId,
  error,
  offline = false,
  snapshotError,
  onRetry,
  onStatusNotice,
  onDecide,
  handoff,
  onDismiss,
  startAt = 0,
  startCard,
}: ApprovalQueueProps<T>) {
  const t = useT();
  const [position, setPosition] = useState(startAt);
  const [outcome, setOutcome] = useState<string>();
  const queue = pendingFirst(items, ({ card }) => card);
  // An answered card leaves or moves behind the waiting ones, so the same position shows the next.
  const index = Math.min(position, queue.length - 1);
  const item = queue[index]!;
  const progress = planProgress(item.card, compacting, t);
  const confirmation = progress ? approvalReview(item.card, t).approvedNote : outcome;
  const move = (next: number) => {
    if (next < 0 || next >= queue.length) return;
    setOutcome(undefined);
    setPosition(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    // Portaled menus bubble through React but are not inside this node; text fields keep their arrows.
    if (!event.currentTarget.contains(target) || target.closest('input, textarea, [role="menu"]')) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    move(event.key === 'ArrowLeft' ? index - 1 : index + 1);
    // The focused control may belong to the card being replaced; keep the keys working from the queue.
    event.currentTarget.focus();
  };
  return (
    <section
      data-testid={testId}
      aria-label={t('approval.ui.requests', 'Approval requests')}
      tabIndex={-1}
      className="flex min-h-0 flex-col gap-2 focus:outline-none"
      onKeyDown={onKeyDown}
    >
      {offline ? (
        <div
          role="status"
          data-testid="approval-queue-offline"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-border bg-po-panel px-3 py-2 text-sm text-po-dim"
        >
          <span>{t('approval.ui.offlineCached', 'Offline · showing cached requests. Reconnect to decide.')}</span>
          {onRetry ? (
            <Button size="sm" variant="outline" onClick={onRetry}>
              {t('approval.ui.retry', 'Retry')}
            </Button>
          ) : null}
        </div>
      ) : snapshotError ? (
        <EmptyState
          data-testid="approval-queue-refresh-error"
          size="inline"
          tone="error"
          title={t('approval.ui.couldNotRefresh', 'Could not refresh')}
          action={onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : null}
      {error ? (
        <p role="alert" className="px-1 text-sm text-po-red">
          {error}
        </p>
      ) : null}
      {confirmation ? (
        <p role="status" className="rounded-md bg-po-tint-green px-3 py-2 text-sm font-medium text-po-green">
          {confirmation}
        </p>
      ) : null}
      {handoff?.transient ? null : (
        <nav
          aria-label={t('approval.ui.requests', 'Approval requests')}
          className="flex items-center justify-between gap-1"
        >
          <Button
            size="icon-md"
            variant="ghost"
            aria-label={t('approval.ui.previous', 'Previous request')}
            disabled={index === 0}
            onClick={() => move(index - 1)}
          >
            <ChevronLeftIcon aria-hidden className="size-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                data-testid="activity-approval-position"
                aria-label={t('approval.ui.showRequests', 'Show every request')}
              >
                <span aria-live="polite">
                  {progress
                    ? t('approval.ui.neutralPosition', '{index} of {count}', { index: index + 1, count: queue.length })
                    : t('approval.ui.position', '{index} of {count} {waiting}', {
                        index: index + 1,
                        count: queue.length,
                        waiting: waitingLabel,
                      })}
                </span>
                <ChevronDownIcon aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" className="max-h-96 w-80 overflow-y-auto">
              <DropdownMenuRadioGroup
                value={item.key}
                onValueChange={(key) => move(queue.findIndex((x) => x.key === key))}
              >
                {queue.map(({ key, card, origin }) => (
                  <DropdownMenuRadioItem key={key} value={key} className="items-start">
                    <span className="flex min-w-0 flex-col">
                      <span className={`text-sm ${waitingOnPerson(card) ? 'text-po-magenta' : 'text-po-dim'}`}>
                        {[
                          approvalReview(card, t).source,
                          planProgress(card, compacting, t) ?? approvalStateLabel(card.state, t),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      <span className="truncate text-sm font-medium text-po-hi">{card.title}</span>
                      {origin ? <span className="truncate text-sm text-po-dim">{origin}</span> : null}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="icon-md"
            variant="ghost"
            aria-label={t('approval.ui.next', 'Next request')}
            disabled={index === queue.length - 1}
            onClick={() => move(index + 1)}
          >
            <ChevronRightIcon aria-hidden className="size-4" />
          </Button>
        </nav>
      )}
      <ApprovalCard
        handoff={handoff}
        key={item.key}
        liveSource={item.liveSource}
        card={item.card}
        progress={progress}
        offline={offline}
        {...(item.error ? { externalError: item.error } : {})}
        {...(item.origin ? { origin: item.origin } : {})}
        {...(item.onOpenSession ? { onOpenSession: item.onOpenSession } : {})}
        {...(item.renderArtifact ? { renderArtifact: item.renderArtifact } : {})}
        {...(item.voiceHint ? { voiceHint: item.voiceHint } : {})}
        {...(item.key === queue[startAt]?.key ? startCard : {})}
        onDecide={(_, decision, feedback, ...review) => onDecide(item, decision, feedback, ...review)}
        onDecided={(note) => {
          setOutcome(note);
          onStatusNotice?.(note);
        }}
        onDismiss={() => {
          onDismiss(item);
          const note = t('approval.ui.dismissedNote', 'Dismissed.');
          setOutcome(note);
          onStatusNotice?.(note);
        }}
      />
    </section>
  );
}

export interface ApprovalCardProps {
  liveSource?: ApprovalActivitySectionProps['liveSource'];
  handoff?: ApprovalActivitySectionProps['handoff'];
  card: ApprovalCardWire;
  progress?: string | undefined;
  /** True while host connection is offline; disables Approve/Reject controls. */
  offline?: boolean;
  /** Card-scoped refusal error from the store. */
  externalError?: string;
  voiceHint?: ReactNode;
  /** Home only: the session and workspace the request came from. */
  origin?: string;
  /** Home only: opens the session that asked. */
  onOpenSession?: () => void;
  renderArtifact?: ApprovalQueueItem['renderArtifact'];
  onDecide: ApprovalActivitySectionProps['onDecide'];
  /** The calm line the queue shows once the server has recorded the answer. */
  onDecided?: (note: string) => void;
  onDismiss: ApprovalActivitySectionProps['onDismiss'];
  /** Stories only: the starting state. */
  startRejecting?: string;
  startError?: string;
  startExpanded?: boolean;
  startArtifactPath?: string;
}

function ArtifactPreview({ render }: { render: () => ReactNode }) {
  const t = useT();
  return (
    render() ?? (
      <p className="p-4 text-sm text-po-dim">{t('approval.ui.artifactUnavailable', 'This artifact is unavailable.')}</p>
    )
  );
}

// Taller text starts in a scrolling box with a toggle; nothing is ever clipped out of reach.
const COLLAPSED_LINES = 6;
const COLLAPSED_CHARS = 300;

/**
 * One approval with all its evidence and both answers in the card. Rejection keeps its draft until the server
 * acknowledges it. A card that changes while open must be checked again before it can be approved.
 */
export function ApprovalCard({
  liveSource,
  card,
  progress,
  offline = false,
  externalError,
  voiceHint,
  origin,
  onOpenSession,
  renderArtifact,
  onDecide,
  onDecided,
  handoff,
  onDismiss,
  startRejecting,
  startError,
  startExpanded = false,
  startArtifactPath,
}: ApprovalCardProps) {
  const t = useT();
  const { source, reviewable, details, contentLabel, rejectDescription, approvedNote } = approvalReview(card, t);
  const mcp = mcpActionReview(card, t);
  const gone = card.sessionGone === true && (card.state === 'pending' || card.state === 'approved');
  const pending = card.state === 'pending' && !gone;
  const approved = card.state === 'approved' && !gone;
  const [rejecting, setRejecting] = useState(startRejecting !== undefined || Boolean(handoff?.feedback(card)));
  const [localFeedback, setLocalFeedback] = useState(startRejecting ?? '');
  const feedback = handoff?.feedback(card) ?? localFeedback;
  const setFeedback = (text: string) => (handoff ? handoff.setFeedback(card, text) : setLocalFeedback(text));
  const [reviewed, setReviewed] = useState(card.revision);
  const [expanded, setExpanded] = useState(startExpanded);
  const [busy, setBusy] = useState<'approve' | 'deny'>();
  const [error, setError] = useState(startError ? { revision: card.revision, message: startError } : undefined);
  const feedbackId = useId();
  const isEscalation = card.operation.kind === 'escalation';
  const isGrant = card.operation.kind === 'grant';
  const current = pending && card.revision === reviewed;
  const authority = approvalAuthorityLabel(card, t);
  const readOnly = card.canDecide === false;
  const shownError = error?.revision === card.revision ? error.message : externalError;
  const stale = shownError === staleDecisionProblem(t);
  const canDecide = current && !stale && !offline && !readOnly && !handoff?.busy?.(card);
  const live = useLiveReview(card, liveSource, canDecide && !progress && reviewable);
  const status = gone
    ? t('approval.ui.sessionGone', 'This session is gone')
    : (progress ?? approvalStateLabel(card.state, t));
  const note = gone
    ? t('approval.ui.goneNote', 'Nothing will run. Dismiss this request to clear it.')
    : approved
      ? (card.reason ?? approvedNote)
      : card.state === 'running'
        ? (card.reason ??
          (progress
            ? t('approval.ui.planAutomatic', 'Po will start implementing the plan automatically. No action needed.')
            : isGrant
              ? t('approval.ui.grantMintingNote', 'Recording your one-time approval. Nothing is running yet.')
              : t('approval.ui.runningNote', 'Po is running this approved call.')))
        : card.state === 'interrupted'
          ? (card.reason ??
            t(
              'approval.ui.interruptedNote',
              'Check what happened before retrying. This will not run again automatically.',
            ))
          : undefined;
  const collapsiblePlan = pending && handoff && isPlanApproval(card);
  const lines = card.content?.split('\n').length ?? 0;
  const tall = lines > COLLAPSED_LINES || (card.content?.length ?? 0) > COLLAPSED_CHARS;
  const decide = async (decision: 'approve' | 'deny') => {
    if (!canDecide || busy || (decision === 'approve' && (!reviewable || live.blocked))) return;
    setBusy(decision);
    setError(undefined);
    const trimmed = feedback.trim();
    let refusal: string | void;
    try {
      refusal = await (decision === 'approve' && live.liveReviewId
        ? onDecide(card, decision, undefined, live.liveReviewId)
        : (decision === 'deny' || isEscalation) && trimmed !== ''
          ? onDecide(card, decision, trimmed)
          : onDecide(card, decision));
    } catch (failure) {
      refusal = decisionFailure({ message: failure instanceof Error ? failure.message : failure }, t);
    }
    setBusy(undefined);
    if (refusal !== undefined) {
      if (decision === 'approve' && live.required) live.invalidate();
      return setError({ revision: card.revision, message: refusal });
    }
    setFeedback('');
    setRejecting(false);
    onDecided?.(
      decision === 'approve'
        ? approvedNote
        : t('approval.ui.rejectedNote', 'Rejected. {description}', { description: rejectDescription }),
    );
  };
  const transfer =
    pending && !readOnly && handoff ? (
      <Button
        className="min-h-11"
        variant="ghost"
        disabled={busy !== undefined || handoff.busy?.(card)}
        onClick={() => handoff.transfer(card)}
      >
        {handoff.transient
          ? t('approval.ui.minimize', 'Minimize to Activity')
          : t('approval.ui.reviewRequest', 'Review')}
      </Button>
    ) : null;
  return (
    <section
      aria-label={card.title}
      aria-busy={(!progress && card.state === 'running') || undefined}
      data-testid={`activity-approval-${card.id}`}
      data-state={card.state}
      className={`@container flex min-h-0 flex-col overflow-hidden rounded-md border border-po-border bg-po-panel in-data-[composer-shape=classic]:rounded-xl in-data-[composer-shape=quiet]:rounded-2xl ${handoff?.transient ? 'max-h-[40dvh]' : 'max-h-[min(calc(100dvh-5rem),36rem)]'}`}
    >
      <div
        data-testid={`activity-approval-body-${card.id}`}
        className="flex min-h-0 flex-auto flex-col gap-4 overflow-y-auto overscroll-contain p-4"
      >
        <div className="grid gap-4 @3xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <p
                role="status"
                className={`text-sm font-medium ${pending && !readOnly ? 'text-po-magenta' : 'text-po-dim'}`}
              >
                {source ? `${source} · ${status}` : status}
              </p>
              {authority ? <p className="text-sm font-medium text-po-text">{authority}</p> : null}
              {mcp && !origin && mcp.context ? (
                <p className="text-sm wrap-anywhere text-po-dim">{mcp.context}</p>
              ) : null}
              <h3 className="text-base font-semibold break-words text-po-hi">{mcp?.heading ?? card.title}</h3>
              {origin || onOpenSession ? (
                <div className="flex flex-wrap items-center justify-between gap-x-3">
                  {origin ? (
                    <p className="text-sm break-words text-po-dim">
                      {t('approval.ui.from', 'From {origin}', { origin })}
                    </p>
                  ) : null}
                  {onOpenSession ? (
                    <Button size="sm" variant="ghost" className="text-po-green" onClick={onOpenSession}>
                      {t('approval.ui.openSession', 'Open session')}
                      <ArrowRightIcon aria-hidden className="size-4" />
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {!progress && !mcp && (
              <p className="text-sm break-words text-po-text">
                {card.canInspectEvidence === false
                  ? card.eligibleAuthority === 'owner'
                    ? t('approval.ui.ownerDetails', 'Only owners and admins can see the details and decide.')
                    : t('approval.ui.hiddenDetails', 'Request details are restricted.')
                  : reviewable
                    ? card.summary
                    : t(
                        'approval.ui.unavailableSchedule',
                        'No schedule details were included, so this request cannot be approved. Reject it and Po can ask again.',
                      )}
              </p>
            )}
            {pending && live.required && !readOnly && (
              <p className="text-sm wrap-anywhere whitespace-pre-wrap text-po-text">
                {live.content ??
                  t(
                    'approval.ui.liveUnavailable',
                    'Open this session on your Mac or paired phone to review private details. Approval requires the exact details.',
                  )}
              </p>
            )}
            {/* A request that cannot be approved still shows the bounded details that did arrive, read only. */}
            {!progress && (reviewable || card.canInspectEvidence !== false) && details.length > 0 ? (
              <dl
                className={
                  mcp
                    ? 'grid gap-1 rounded-md border border-po-border p-3 text-sm'
                    : 'grid grid-cols-[fit-content(33%)_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm'
                }
              >
                {details.map(({ label, value }, index) => (
                  <div key={index + ':' + label} className={mcp ? 'flex gap-3' : 'contents'}>
                    <dt className={mcp ? 'w-1/3 wrap-anywhere text-po-dim' : 'wrap-anywhere text-po-dim'}>{label}</dt>
                    <dd
                      className={
                        mcp
                          ? 'min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap text-po-hi'
                          : 'min-w-0 wrap-anywhere text-po-hi focus-visible:outline-po-green'
                      }
                      tabIndex={0}
                      title={value}
                    >
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {mcp ? (
              <div className="grid gap-1 rounded-md border border-po-border p-3 text-sm wrap-anywhere">
                <h4 className="font-semibold text-po-hi">{card.title}</h4>
                <p className="text-po-text">{card.summary}</p>
              </div>
            ) : null}
          </div>
          {!progress && reviewable && (card.content !== undefined || (card.artifacts?.length ?? 0) > 0) ? (
            <div className="flex min-w-0 flex-col gap-3">
              {card.content !== undefined && collapsiblePlan ? (
                <details onToggle={(event) => handoff.pause('preview', event.currentTarget.open)}>
                  <summary className="cursor-pointer text-sm font-semibold text-po-green">
                    {t('approval.ui.savedPlan', 'Saved plan')}
                  </summary>
                  <pre
                    tabIndex={0}
                    className="mt-2 max-h-60 overflow-y-auto rounded-md border border-po-border bg-po-bg p-3 font-mono text-sm leading-relaxed break-words whitespace-pre-wrap text-po-hi"
                  >
                    {card.content}
                  </pre>
                </details>
              ) : card.content !== undefined ? (
                <div className="flex flex-col gap-1">
                  <h4 className="text-sm font-semibold text-po-hi">{contentLabel}</h4>
                  <pre
                    tabIndex={0}
                    className={`overflow-y-auto rounded-md border border-po-border bg-po-bg p-3 font-mono text-sm leading-relaxed break-words whitespace-pre-wrap text-po-hi ${expanded ? '' : 'max-h-36'}`}
                  >
                    {card.content}
                  </pre>
                  {tall ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="self-start text-po-green @3xl:hidden"
                      aria-expanded={expanded}
                      onClick={() => {
                        handoff?.pause('preview', !expanded);
                        setExpanded(!expanded);
                      }}
                    >
                      {expanded
                        ? t('approval.ui.showLess', 'Show less')
                        : lines > COLLAPSED_LINES
                          ? t('approval.ui.showLines', 'Show all {count} lines', { count: lines })
                          : t('approval.ui.showAll', 'Show all')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {card.artifacts && card.artifacts.length > 0 ? (
                <div className="flex flex-col gap-1" role="group" aria-label={t('approval.ui.files', 'Files to check')}>
                  <h4 className="text-sm font-semibold text-po-hi">{t('approval.ui.files', 'Files to check')}</h4>
                  <div className="flex flex-wrap gap-2">
                    {card.artifacts.map(({ path, label }, index) => (
                      <Dialog
                        onOpenChange={(open) => handoff?.pause('evidence', open)}
                        key={`${path}:${index}`}
                        defaultOpen={
                          path === startArtifactPath &&
                          card.artifacts?.findIndex((item) => item.path === path) === index
                        }
                      >
                        <DialogTrigger asChild>
                          <Button size="sm" variant="outline" className="font-mono">
                            {label}
                          </Button>
                        </DialogTrigger>
                        <DialogContent width="lg" aria-describedby={undefined}>
                          <DialogHeader dismissible closeLabel={t('approval.ui.closePreview', 'Close preview')}>
                            <DialogTitle>{label}</DialogTitle>
                          </DialogHeader>
                          <ArtifactPreview
                            render={() => {
                              // Matched by path among evidence pins: a report pin may hold index 0.
                              const pinIndex = pinIndexForArtifact(card, path);
                              return pinIndex === undefined ? undefined : renderArtifact?.(path, card, pinIndex);
                            }}
                          />
                        </DialogContent>
                      </Dialog>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {pending && card.revision !== reviewed ? (
          <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-po-dim">
            {t('approval.ui.stale', 'This request changed while you were reading. Review it again before deciding.')}
            <Button size="sm" variant="outline" onClick={() => setReviewed(card.revision)}>
              {t('approval.ui.checked', 'I reviewed it')}
            </Button>
          </div>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-sm text-po-red">
            {shownError}
          </p>
        ) : null}
        {handoff?.transient && !isComputerConsent(card) ? (
          <p className="text-sm text-po-dim">
            {t(
              'approval.ui.handoffHint',
              'Moves to Activity after 15 seconds of inactivity. Nothing changes without approval.',
            )}
          </p>
        ) : null}
      </div>
      {pending || note || handoff?.transient || (canDecide && voiceHint) || gone ? (
        <div className="flex max-h-[min(32dvh,24rem)] shrink-0 overflow-y-auto overscroll-contain flex-col gap-2 border-t border-po-border bg-po-panel px-4 py-3">
          {pending && rejecting && !isEscalation ? (
            <div className="flex flex-col gap-2">
              <label htmlFor={feedbackId} className="text-sm font-medium text-po-hi">
                {t('approval.ui.feedback', 'Tell Po what to change (optional)')}
              </label>
              <Textarea
                id={feedbackId}
                autoFocus
                rows={3}
                disabled={busy !== undefined}
                maxLength={PO_APPROVAL_TEXT_LIMITS.feedback}
                value={feedback}
                aria-describedby={`${feedbackId}-help`}
                onChange={(event) => setFeedback(event.target.value)}
              />
              <p id={`${feedbackId}-help`} className="text-sm text-po-dim">
                {rejectDescription}{' '}
                {t('approval.ui.rejectionHelp', 'Your feedback goes to the session that requested this.')}
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  className="min-h-11"
                  variant="ghost"
                  disabled={busy !== undefined}
                  onClick={() => setRejecting(false)}
                >
                  {t('approval.ui.back', 'Back')}
                </Button>
                <Button
                  className="min-h-11"
                  variant="outline"
                  disabled={!canDecide || busy !== undefined}
                  aria-busy={busy !== undefined || undefined}
                  onClick={() => void decide('deny')}
                >
                  {busy === 'deny'
                    ? t('approval.ui.rejecting', 'Rejecting…')
                    : t('approval.ui.sendRejection', 'Send rejection')}
                </Button>
                {transfer}
              </div>
            </div>
          ) : pending ? (
            <div className="grid gap-2">
              {card.pinnedEvidenceCount ? (
                <p className="text-xs text-po-dim">
                  {t('approval.ui.pinnedEvidenceCount', '{count} pinned evidence snapshots', {
                    count: String(card.pinnedEvidenceCount),
                  })}
                </p>
              ) : null}
              {readOnly ? (
                <p role="status" className="text-xs text-po-dim">
                  {t('approval.ui.readOnly', 'View-only access. You cannot decide this request.')}
                </p>
              ) : isEscalation ? (
                <div className="flex flex-col gap-2">
                  <label htmlFor={feedbackId} className="text-sm font-medium text-po-hi">
                    {t('approval.ui.escalationNote', 'Add a note for the agent (optional)')}
                  </label>
                  <Textarea
                    id={feedbackId}
                    rows={2}
                    disabled={!canDecide || busy !== undefined}
                    maxLength={PO_APPROVAL_TEXT_LIMITS.feedback}
                    value={feedback}
                    aria-describedby={`${feedbackId}-help`}
                    onChange={(event) => setFeedback(event.target.value)}
                  />
                  <p id={`${feedbackId}-help`} className="text-xs text-po-dim">
                    {t(
                      'approval.ui.escalationDecisionOnlyHelp',
                      'Decision only. Your answer and optional note go to the session; no tool runs automatically.',
                    )}
                  </p>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      className="min-h-11"
                      variant="outline"
                      disabled={!canDecide || busy !== undefined}
                      aria-busy={busy === 'deny' || undefined}
                      onClick={() => void decide('deny')}
                    >
                      {busy === 'deny' ? t('approval.ui.rejecting', 'Rejecting…') : t('approval.ui.reject', 'Reject')}
                    </Button>
                    <Button
                      className="min-h-11"
                      variant="primary"
                      disabled={live.blocked || !canDecide || busy !== undefined}
                      aria-busy={busy === 'approve' || undefined}
                      onClick={() => void decide('approve')}
                    >
                      {busy === 'approve'
                        ? t('approval.ui.approving', 'Approving…')
                        : t('approval.ui.approve', 'Approve')}
                    </Button>
                    {transfer}
                  </div>
                </div>
              ) : (
                <div className={handoff?.transient ? 'flex flex-wrap gap-2' : 'flex flex-wrap justify-end gap-2'}>
                  {reviewable ? (
                    <Button
                      className="min-h-11"
                      variant="primary"
                      disabled={live.blocked || !canDecide || busy !== undefined}
                      aria-busy={busy !== undefined || undefined}
                      onClick={() => void decide('approve')}
                    >
                      {busy === 'approve'
                        ? t('approval.ui.approving', 'Approving…')
                        : (mcp?.action ?? t('approval.ui.approve', 'Approve'))}
                    </Button>
                  ) : null}

                  <Button
                    className="min-h-11"
                    variant="outline"
                    disabled={!canDecide || busy !== undefined}
                    onClick={() => setRejecting(true)}
                  >
                    {t('approval.ui.reject', 'Reject')}
                  </Button>
                  {transfer}
                </div>
              )}
            </div>
          ) : note ? (
            <p role="status" className="text-sm text-po-dim">
              {note}
            </p>
          ) : null}
          {!live.required && canDecide && voiceHint ? <p className="text-sm text-po-dim">{voiceHint}</p> : null}
          {gone ? (
            <Button size="sm" variant="ghost" className="self-start" onClick={() => onDismiss(card)}>
              {t('approval.ui.dismiss', 'Dismiss')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
