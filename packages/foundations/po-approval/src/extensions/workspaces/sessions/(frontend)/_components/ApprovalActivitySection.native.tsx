import type { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import { useT } from '@agimon-ai/po-core/native';
import {
  ArrowRightIcon,
  Button,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  Markdown,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Textarea,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import {
  approvalReview,
  mcpActionReview,
  approvalAuthorityLabel,
  waitingOnPerson,
  approvalStateLabel,
  planProgress,
  isPlanApproval,
  decisionFailure,
  pendingFirst,
  pinIndexForArtifact,
  staleDecisionProblem,
} from '../_lib/approvalActivityModel';
import { useLiveReview } from '../_lib/liveReview';
import { useApprovalVoiceHint } from '../_lib/useApprovalVoiceHint';
import {
  type ApprovalActivitySectionProps,
  type ApprovalQueueItem,
  type ApprovalQueueProps,
} from './ApprovalActivitySection.types';

// Keep the limit in sync at typecheck time without requiring a new export from the native shell.
const FEEDBACK_MAX_LENGTH = 2000 satisfies typeof PO_APPROVAL_TEXT_LIMITS.feedback;

/** The Approval group's body in the phone's Activity: this session's requests, one at a time. See the web. */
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
  renderEvidence,
  renderReport,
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
      <View style={styles.section}>
        {snapshotError || offline ? (
          <EmptyState
            testID="activity-approvals-refresh-error"
            tone="error"
            size="inline"
            title={t('approval.ui.loadFailure', 'Po could not load approval requests.')}
            description={offline ? t('approval.ui.reconnect', 'Reconnect to try again.') : undefined}
            action={onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
          />
        ) : null}
        {lastOutcome ? (
          <Text accessibilityLiveRegion="polite" testID="approval-last-outcome" style={styles.outcome}>
            {lastOutcome}
          </Text>
        ) : null}
        {!offline && !snapshotError ? (
          <Text style={styles.meta}>{t('approval.ui.empty', 'Nothing is waiting for your approval.')}</Text>
        ) : null}
      </View>
    );
  }
  return (
    <View style={styles.section}>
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
          ...(renderEvidence ? { renderEvidence } : {}),
          ...(renderReport ? { renderReport } : {}),
        }))}
        {...(error ? { error } : {})}
        offline={offline}
        {...(snapshotError ? { snapshotError } : {})}
        {...(onRetry ? { onRetry } : {})}
        onStatusNotice={handleStatusNotice}
        onDecide={({ card }, decision, feedback, ...review) => onDecide(card, decision, feedback, ...review)}
        onDismiss={({ card }) => onDismiss(card)}
      />
    </View>
  );
}

/** Home and Activity share this: one request at a time, the count opens every request in a sheet. */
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
  return (
    <View testID={testId} style={styles.section}>
      {offline ? (
        <View style={styles.banner} testID="approval-queue-offline">
          <Text accessibilityLiveRegion="polite" style={styles.bannerText}>
            {t('approval.ui.offlineCached', 'Offline · showing cached requests. Reconnect to decide.')}
          </Text>
          {onRetry ? (
            <Button variant="outline" size="sm" onPress={onRetry}>
              {t('approval.ui.retry', 'Retry')}
            </Button>
          ) : null}
        </View>
      ) : snapshotError ? (
        <View style={styles.banner} testID="approval-queue-refresh-error">
          <Text accessibilityRole="alert" style={[styles.bannerText, styles.error]}>
            {t('approval.ui.couldNotRefresh', 'Could not refresh')}
          </Text>
          {onRetry ? (
            <Button variant="outline" size="sm" onPress={onRetry}>
              {t('approval.ui.retry', 'Retry')}
            </Button>
          ) : null}
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={[styles.meta, styles.error]}>
          {error}
        </Text>
      ) : null}
      {confirmation ? (
        <Text accessibilityLiveRegion="polite" style={styles.outcome}>
          {confirmation}
        </Text>
      ) : null}
      {handoff?.transient ? null : (
        <View style={styles.bar}>
          <Button
            variant="ghost"
            size="icon-md"
            accessibilityLabel={t('approval.ui.previous', 'Previous request')}
            disabled={index === 0}
            onPress={() => move(index - 1)}
          >
            <ChevronLeftIcon size={16} />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              testID="activity-approval-position"
              variant="ghost"
              size="sm"
              accessibilityHint={t('approval.ui.showsRequests', 'Shows every request')}
            >
              {progress
                ? t('approval.ui.neutralPosition', '{index} of {count}', { index: index + 1, count: queue.length })
                : t('approval.ui.position', '{index} of {count} {waiting}', {
                    index: index + 1,
                    count: queue.length,
                    waiting: waitingLabel,
                  })}
              <ChevronDownIcon size={16} />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuRadioGroup
                value={item.key}
                onValueChange={(key) => move(queue.findIndex((x) => x.key === key))}
              >
                {queue.map(({ key, card, origin }) => (
                  <DropdownMenuRadioItem key={key} value={key}>
                    <View style={styles.row}>
                      <Text style={[styles.meta, waitingOnPerson(card) && styles.status]}>
                        {[
                          approvalReview(card, t).source,
                          planProgress(card, compacting, t) ?? approvalStateLabel(card.state, t),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Text>
                      <Text numberOfLines={1} style={styles.label}>
                        {card.title}
                      </Text>
                      {origin ? (
                        <Text numberOfLines={1} style={styles.meta}>
                          {origin}
                        </Text>
                      ) : null}
                    </View>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon-md"
            accessibilityLabel={t('approval.ui.next', 'Next request')}
            disabled={index === queue.length - 1}
            onPress={() => move(index + 1)}
          >
            <ChevronRightIcon size={16} />
          </Button>
        </View>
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
        {...(item.renderEvidence ? { renderEvidence: item.renderEvidence } : {})}
        {...(item.renderReport ? { renderReport: item.renderReport } : {})}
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
    </View>
  );
}

export interface ApprovalCardProps {
  liveSource?: ApprovalActivitySectionProps['liveSource'];
  handoff?: ApprovalActivitySectionProps['handoff'];
  card: ApprovalCardWire;
  progress?: string | undefined;
  offline?: boolean;
  externalError?: string;
  voiceHint?: string;
  /** Home only: the session and workspace the request came from. */
  origin?: string;
  /** Home only: opens the session that asked. */
  onOpenSession?: () => void;
  renderArtifact?: ApprovalQueueItem['renderArtifact'];
  renderEvidence?: ApprovalQueueItem['renderEvidence'];
  renderReport?: ApprovalQueueItem['renderReport'];
  onDecide: ApprovalActivitySectionProps['onDecide'];
  onDecided?: (note: string) => void;
  onDismiss: ApprovalActivitySectionProps['onDismiss'];
  /** Stories only: the starting state. */
  startRejecting?: string;
  startError?: string;
  startExpanded?: boolean;
  startArtifactPath?: string;
}

const COLLAPSED_LINES = 6;

/** The phone's approval: every fact and both answers in the card. See the web card. */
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
  renderEvidence,
  renderReport,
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
  const { height: viewportHeight } = useWindowDimensions();
  const contentMaxHeight = Math.max(160, Math.min(320, Math.floor(viewportHeight * 0.42)));
  const { source, reviewable, details, contentLabel, rejectDescription, approvedNote } = approvalReview(card, t);
  const mcp = mcpActionReview(card, t);
  const gone = card.sessionGone === true && (card.state === 'pending' || card.state === 'approved');
  const pending = card.state === 'pending' && !gone;
  const approved = card.state === 'approved' && !gone;
  const [rejecting, setRejecting] = useState(startRejecting !== undefined || Boolean(handoff?.feedback(card)));
  // Reconnect may replace the proposal in-place. A draft belongs to one request revision.
  const [draft, setDraft] = useState({ id: card.id, revision: card.revision, text: startRejecting ?? '' });
  const feedback =
    handoff?.feedback(card) ?? (draft.id === card.id && draft.revision === card.revision ? draft.text : '');
  const setFeedback = (text: string) =>
    handoff ? handoff.setFeedback(card, text) : setDraft({ id: card.id, revision: card.revision, text });
  const [reviewed, setReviewed] = useState(card.revision);
  const [expanded, setExpanded] = useState(startExpanded);
  // Measured once at full height, so the toggle also appears when wrapping alone makes the text tall.
  const [contentLines, setContentLines] = useState<number>();
  const [busy, setBusy] = useState<'approve' | 'deny'>();
  const [error, setError] = useState(startError ? { revision: card.revision, message: startError } : undefined);
  // The pinned snapshot is found by path among evidence pins; undefined means nothing was pinned for it.
  const [activeArtifact, setActiveArtifact] = useState<{ path: string; label: string; pinIndex?: number } | null>(
    () => {
      const artifact = startArtifactPath
        ? card.artifacts?.find((entry) => entry.path === startArtifactPath)
        : undefined;
      if (!artifact) return null;
      const pinIndex = pinIndexForArtifact(card, artifact.path);
      return { path: artifact.path, label: artifact.label, ...(pinIndex === undefined ? {} : { pinIndex }) };
    },
  );
  const [reportOpen, setReportOpen] = useState(false);
  // The report and files sit outside the capped review scroll, so they never hide below its fold.
  const hasEvidence =
    !progress &&
    reviewable &&
    ((card.report !== undefined && renderReport !== undefined) || (card.artifacts?.length ?? 0) > 0);
  const isEscalation = card.operation.kind === 'escalation';
  const isGrant = card.operation.kind === 'grant';
  const isPlan = isPlanApproval(card);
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
  const sourceLines = card.content?.split('\n').length ?? 0;
  // Hosts without text layout events fall back to counting the text's own lines.
  const tall = (contentLines ?? sourceLines) > COLLAPSED_LINES;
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
    pending && !readOnly && handoff?.transient ? (
      <Button
        size="card"
        variant="ghost"
        disabled={busy !== undefined || handoff.busy?.(card)}
        onPress={() => handoff.transfer(card)}
      >
        {t('approval.ui.later', 'Later')}
      </Button>
    ) : null;
  return (
    <View style={styles.card} accessibilityLabel={card.title} accessibilityState={{ busy: card.state === 'running' }}>
      <ScrollView
        nestedScrollEnabled
        testID="approval-content-scroll"
        style={[styles.reviewScroll, { maxHeight: contentMaxHeight }]}
        contentContainerStyle={styles.reviewContent}
        onTouchStart={() => handoff?.pause('preview', true)}
        onTouchEnd={() => {
          if (!expanded) handoff?.pause('preview', false);
        }}
        onTouchCancel={() => {
          if (!expanded) handoff?.pause('preview', false);
        }}
        onScrollBeginDrag={() => handoff?.pause('preview', true)}
        onScrollEndDrag={() => {
          if (!expanded) handoff?.pause('preview', false);
        }}
        onMomentumScrollBegin={() => handoff?.pause('preview', true)}
        onMomentumScrollEnd={() => {
          if (!expanded) handoff?.pause('preview', false);
        }}
      >
        <View style={styles.stack}>
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.meta, pending && !readOnly ? styles.status : styles.quietStatus]}
          >
            {source ? `${source} · ${status}` : status}
          </Text>
          {authority ? <Text style={styles.meta}>{authority}</Text> : null}
          {mcp && !origin && mcp.context ? <Text style={styles.meta}>{mcp.context}</Text> : null}
          <Text accessibilityRole="header" style={styles.title}>
            {mcp?.heading ?? card.title}
          </Text>
          {origin ? <Text style={styles.meta}>{t('approval.ui.from', 'From {origin}', { origin })}</Text> : null}
          {onOpenSession ? (
            <Button
              variant="ghost"
              size="sm"
              style={styles.start}
              accessibilityLabel={t('approval.ui.openSessionFor', 'Open the session for {title}', {
                title: card.title,
              })}
              onPress={onOpenSession}
            >
              {t('approval.ui.openSession', 'Open session')}
              <ArrowRightIcon size={16} />
            </Button>
          ) : null}
        </View>
        {!progress && !mcp && (
          <Text style={styles.text}>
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
          </Text>
        )}
        {pending && live.required && !readOnly && (
          <Text selectable style={styles.text}>
            {live.content ??
              t(
                'approval.ui.liveUnavailable',
                'Open this session on your Mac or paired phone to review private details. Approval requires the exact details.',
              )}
          </Text>
        )}
        {/* A request that cannot be approved still shows the bounded details that did arrive, read only. */}
        {!progress && (reviewable || card.canInspectEvidence !== false) && details.length > 0 ? (
          <View style={mcp || handoff?.transient ? styles.reviewGroup : styles.stack}>
            {details.map(({ label, value }, index) => (
              <View key={index + ':' + label} style={mcp ? styles.reviewRow : styles.detail}>
                <Text style={mcp ? [styles.meta, styles.reviewLabel] : styles.meta}>{label}</Text>
                <Text selectable style={mcp ? [styles.text, styles.reviewValue] : styles.text}>
                  {value}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {mcp ? (
          <View style={styles.reviewGroup}>
            <Text style={styles.label}>{card.title}</Text>
            <Text selectable style={styles.text}>
              {card.summary}
            </Text>
          </View>
        ) : null}
        {!progress && reviewable && card.content !== undefined && isPlan ? (
          <Sheet defaultOpen={startExpanded} onOpenChange={(open) => handoff?.pause('evidence', open)}>
            <SheetTrigger variant="outline" size="lg" style={styles.start}>
              {contentLabel}
              <ChevronRightIcon size={16} />
            </SheetTrigger>
            <SheetContent
              footer={
                <SheetFooter>
                  <SheetClose variant="outline" size="card">
                    {t('approval.ui.back', 'Back')}
                  </SheetClose>
                </SheetFooter>
              }
            >
              <SheetHeader dismissible={false}>
                <SheetTitle>{contentLabel}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <PlanText text={card.content} />
              </SheetBody>
            </SheetContent>
          </Sheet>
        ) : !progress && reviewable && card.content !== undefined ? (
          <View style={styles.stack}>
            <Text accessibilityRole="header" style={styles.label}>
              {contentLabel}
            </Text>
            <View style={styles.well}>
              <Text
                selectable
                style={styles.mono}
                {...(tall && !expanded ? { numberOfLines: COLLAPSED_LINES } : {})}
                onTextLayout={(event) => {
                  if (contentLines === undefined) setContentLines(event.nativeEvent.lines.length);
                }}
              >
                {card.content}
              </Text>
            </View>
            {tall ? (
              <Button
                variant="ghost"
                size="sm"
                style={styles.start}
                onPress={() => {
                  handoff?.pause('preview', !expanded);
                  setExpanded(!expanded);
                }}
              >
                {expanded
                  ? t('approval.ui.showLess', 'Show less')
                  : sourceLines > COLLAPSED_LINES
                    ? t('approval.ui.showLines', 'Show all {count} lines', { count: sourceLines })
                    : t('approval.ui.showAll', 'Show all')}
              </Button>
            ) : null}
          </View>
        ) : null}
        {pending && card.revision !== reviewed ? (
          <View style={styles.stack}>
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {t('approval.ui.stale', 'This request changed while you were reading. Review it again before deciding.')}
            </Text>
            <Button variant="outline" size="sm" style={styles.start} onPress={() => setReviewed(card.revision)}>
              {t('approval.ui.checked', 'I reviewed it')}
            </Button>
          </View>
        ) : null}
        {shownError ? (
          <Text accessibilityRole="alert" style={[styles.meta, styles.error]}>
            {shownError}
          </Text>
        ) : null}
      </ScrollView>
      {hasEvidence ? (
        <View style={styles.evidenceStrip} testID="approval-evidence-strip">
          {!progress && reviewable && card.report !== undefined && renderReport ? (
            <View style={styles.stack}>
              <Button
                variant="outline"
                size="card"
                style={styles.start}
                testID="approval-open-report"
                accessibilityLabel={t('approval.ui.openReportFor', 'Open the report for {title}', {
                  title: card.title,
                })}
                onPress={() => {
                  handoff?.pause('evidence', true);
                  setReportOpen(true);
                }}
              >
                {card.report.label || t('approval.ui.report', 'Report')}
              </Button>
              {reportOpen
                ? renderReport({
                    card,
                    onClose: () => {
                      handoff?.pause('evidence', false);
                      setReportOpen(false);
                    },
                  })
                : null}
            </View>
          ) : null}
          {!progress && reviewable && card.artifacts && card.artifacts.length > 0 ? (
            <View style={styles.stack}>
              <Text accessibilityRole="header" style={styles.label}>
                {t('approval.ui.files', 'Files to check')}
              </Text>
              <View style={styles.artifactChips}>
                {card.artifacts.map(({ path, label }, index) => (
                  <Button
                    key={`${path}:${index}`}
                    variant="outline"
                    size="sm"
                    testID={`approval-artifact-chip-${index}`}
                    onPress={() => {
                      handoff?.pause('evidence', true);
                      const pinIndex = pinIndexForArtifact(card, path);
                      setActiveArtifact({ path, label, ...(pinIndex === undefined ? {} : { pinIndex }) });
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </View>
              {renderEvidence ? (
                activeArtifact ? (
                  renderEvidence({
                    card,
                    path: activeArtifact.path,
                    onClose: () => {
                      handoff?.pause('evidence', false);
                      setActiveArtifact(null);
                    },
                  })
                ) : null
              ) : (
                <Sheet
                  open={activeArtifact !== null}
                  onOpenChange={(open) => {
                    if (!open) {
                      handoff?.pause('evidence', false);
                      setActiveArtifact(null);
                    }
                  }}
                >
                  <SheetContent>
                    <SheetHeader>
                      <SheetTitle>{activeArtifact?.label ?? ''}</SheetTitle>
                    </SheetHeader>
                    <SheetBody>
                      {activeArtifact
                        ? ((activeArtifact.pinIndex === undefined
                            ? undefined
                            : renderArtifact?.(activeArtifact.path, card, activeArtifact.pinIndex)) ?? (
                            <Text style={styles.meta}>
                              {t('approval.ui.artifactUnavailable', 'This artifact is unavailable.')}
                            </Text>
                          ))
                        : null}
                    </SheetBody>
                  </SheetContent>
                </Sheet>
              )}
            </View>
          ) : null}
        </View>
      ) : null}
      {pending && rejecting && !isEscalation ? (
        <View style={[styles.stack, styles.footer]}>
          <Text style={styles.label}>{t('approval.ui.feedback', 'Tell Po what to change (optional)')}</Text>
          <View style={styles.well}>
            <Textarea
              variant="bare"
              accessibilityLabel={t('approval.ui.feedback', 'Tell Po what to change (optional)')}
              accessibilityHint={t(
                'approval.ui.rejectionHelp',
                'Your feedback goes to the session that requested this.',
              )}
              rows={3}
              maxLength={FEEDBACK_MAX_LENGTH}
              disabled={busy !== undefined}
              value={feedback}
              onFocus={() => handoff?.pause('editing', true)}
              onBlur={() => handoff?.pause('editing', false)}
              onChangeText={setFeedback}
            />
          </View>
          <Text style={styles.meta}>
            {rejectDescription}{' '}
            {t('approval.ui.rejectionHelp', 'Your feedback goes to the session that requested this.')}
          </Text>
          <View style={styles.actions}>
            <Button variant="ghost" size="card" disabled={busy !== undefined} onPress={() => setRejecting(false)}>
              {t('approval.ui.back', 'Back')}
            </Button>
            <Button
              variant="outline"
              size="card"
              disabled={!canDecide || busy !== undefined}
              loading={busy === 'deny'}
              onPress={() => void decide('deny')}
            >
              {t('approval.ui.sendRejection', 'Send rejection')}
            </Button>
            {transfer}
          </View>
        </View>
      ) : pending ? (
        <View style={[styles.stack, styles.footer]}>
          {card.pinnedEvidenceCount ? (
            <Text style={styles.meta}>
              {t('approval.ui.pinnedEvidenceCount', '{count} pinned evidence snapshots', {
                count: String(card.pinnedEvidenceCount),
              })}
            </Text>
          ) : null}
          {readOnly ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {t('approval.ui.readOnly', 'View-only access. You cannot decide this request.')}
            </Text>
          ) : isEscalation ? (
            <View style={styles.stack}>
              <Text style={styles.label}>{t('approval.ui.escalationNote', 'Add a note for the agent (optional)')}</Text>
              <View style={styles.well}>
                <Textarea
                  variant="bare"
                  accessibilityLabel={t('approval.ui.escalationNote', 'Add a note for the agent (optional)')}
                  rows={2}
                  disabled={!canDecide || busy !== undefined}
                  maxLength={FEEDBACK_MAX_LENGTH}
                  value={feedback}
                  onFocus={() => handoff?.pause('editing', true)}
                  onBlur={() => handoff?.pause('editing', false)}
                  onChangeText={setFeedback}
                  placeholder={t('approval.ui.escalationNotePlaceholder', 'Optional guidance for this decision')}
                />
              </View>
              <Text style={styles.meta}>
                {t(
                  'approval.ui.escalationDecisionOnlyHelp',
                  'Decision only. Your answer and optional note go to the session; no tool runs automatically.',
                )}
              </Text>
              <View style={styles.actions}>
                <Button
                  variant="outline"
                  size="card"
                  disabled={!canDecide || busy !== undefined}
                  loading={busy === 'deny'}
                  onPress={() => void decide('deny')}
                >
                  {t('approval.ui.reject', 'Reject')}
                </Button>
                <Button
                  variant="primary"
                  size="card"
                  disabled={live.blocked || !canDecide || busy !== undefined}
                  loading={busy === 'approve'}
                  onPress={() => void decide('approve')}
                >
                  {t('approval.ui.approve', 'Approve')}
                </Button>
                {transfer}
              </View>
            </View>
          ) : (
            <View style={handoff?.transient ? styles.promptActions : styles.actions}>
              {reviewable ? (
                <Button
                  variant="primary"
                  size="card"
                  disabled={live.blocked || !canDecide || busy !== undefined}
                  loading={busy === 'approve'}
                  onPress={() => void decide('approve')}
                >
                  {mcp?.action ?? t('approval.ui.approve', 'Approve')}
                </Button>
              ) : null}

              <Button
                variant="outline"
                size="card"
                disabled={!canDecide || busy !== undefined}
                onPress={() => setRejecting(true)}
              >
                {t('approval.ui.reject', 'Reject')}
              </Button>
              {transfer}
            </View>
          )}
        </View>
      ) : note ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {note}
        </Text>
      ) : null}
      {!live.required && canDecide && voiceHint ? <Text style={styles.meta}>{voiceHint}</Text> : null}
      {gone ? (
        <Button variant="ghost" style={styles.start} onPress={() => onDismiss(card)}>
          {t('approval.ui.dismiss', 'Dismiss')}
        </Button>
      ) : null}
    </View>
  );
}

/** Markdown draws no HTML comments or blocks, so a plan holding any says so. */
const HIDDEN_HTML = /<(?:!--|\/?[a-z])/i;

/** The whole plan as a document, never paged, with its exact source one tap away. */
function PlanText({ text }: { text: string }) {
  const t = useT();
  const [source, setSource] = useState(false);
  return (
    <>
      {!source && HIDDEN_HTML.test(text) ? (
        <Text style={styles.meta}>
          {t(
            'approval.ui.planHtmlHidden',
            'This plan contains HTML that may not show here. View the source to see it.',
          )}
        </Text>
      ) : null}
      <Button variant="ghost" size="sm" style={styles.start} onPress={() => setSource(!source)}>
        {source ? t('approval.ui.viewFormatted', 'View formatted') : t('approval.ui.viewSource', 'View source')}
      </Button>
      {source ? (
        <Text selectable style={styles.mono}>
          {text}
        </Text>
      ) : (
        <Markdown text={text} initialPage={Infinity} />
      )}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing(2) },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  row: { gap: theme.spacing(0.5), flexShrink: 1 },
  card: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  reviewRow: { flexDirection: 'row', gap: theme.spacing(2) },
  reviewLabel: { flex: 1 },
  reviewValue: { flex: 2 },
  reviewGroup: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  stack: { gap: theme.spacing(1) },
  start: { alignSelf: 'flex-start' },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    color: theme.colors.hi,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  // Label above value: a phone is too narrow for a label column beside long ids and paths.
  detail: { gap: theme.spacing(0.5) },
  status: { color: theme.colors.magenta, fontWeight: theme.fontWeight.medium },
  quietStatus: { fontWeight: theme.fontWeight.medium },
  error: { color: theme.colors.red },
  outcome: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.green,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors['tint-green'],
  },
  well: {
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
  },
  reviewScroll: { flexGrow: 0, flexShrink: 1 },
  reviewContent: { gap: theme.spacing(3) },
  footer: { borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: theme.spacing(3) },
  promptActions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: theme.spacing(2) },
  artifactChips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  evidenceStrip: {
    gap: theme.spacing(3),
    paddingTop: theme.spacing(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  banner: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  bannerText: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
