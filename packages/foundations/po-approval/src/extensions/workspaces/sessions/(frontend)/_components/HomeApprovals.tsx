import { useT } from '@agimon-ai/po-core/web';
import { Badge, Button, Panel, ShieldIcon } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useRef, useState } from 'react';

import { actionableCount, approvalOrigin } from '../_lib/approvalActivityModel';
import { ApprovalQueue } from './ApprovalActivitySection';
import type { HomeApprovalsProps } from './HomeApprovals.types';

/** Home's approvals from every session, one at a time, each naming the session that asked; nothing while nothing waits. */
export function HomeApprovals({
  liveSource,
  approvals,
  attention,
  focus,
  offline = false,
  snapshotError,
  onRetry,
  onStatusNotice,
  onDecide,
  onDismiss,
  onOpenSession,
  renderArtifact,
  startAt,
  startCard,
}: HomeApprovalsProps) {
  const t = useT();
  const [lastOutcome, setLastOutcome] = useState<string>();
  const handleStatusNotice = (note: string) => {
    setLastOutcome(note);
    onStatusNotice?.(note);
  };
  const rows = attention?.rows ?? [];
  const [reviewed, setReviewed] = useState<string>();
  const reviewButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const checkpoint = useRef<{ list: HTMLElement; top: number }>(undefined);
  const reviewing = !!focus;
  useLayoutEffect(() => {
    if (reviewing) {
      setReviewed(focus.requestKey);
      backButton.current?.focus();
    } else if (reviewed) {
      const saved = checkpoint.current;
      if (saved?.list.isConnected) saved.list.scrollTop = saved.top;
      const target = reviewButton.current ?? heading.current ?? saved?.list;
      target?.focus({ preventScroll: !!saved });
      checkpoint.current = undefined;
      setReviewed(undefined);
    }
  }, [reviewing, focus?.requestKey, reviewed]);
  const title = rows.length
    ? t('approval.ui.attention', 'Needs your approval')
    : focus?.status === 'resolved-elsewhere'
      ? t('approval.ui.resolved', 'Request resolved')
      : t('approval.ui.title', 'Approvals');
  const status = focus?.loading
    ? t('approval.ui.checkingRequest', 'Checking this request…')
    : focus?.changed
      ? t('approval.ui.requestChangedReview', 'This request changed. Return to Home to review the latest version.')
      : focus?.status === 'unavailable'
        ? t('approval.ui.requestUnavailable', 'This request is unavailable.')
        : focus?.status === 'resolved-elsewhere'
          ? t('approval.ui.resolvedElsewhere', 'This request was resolved on another device.')
          : undefined;
  if (!focus && !rows.length && approvals.length === 0 && !offline && !snapshotError && !lastOutcome) return null;
  const pendingCount = rows.length + actionableCount(approvals.map((approval) => approval.card));
  const badgeLabel =
    pendingCount === 1
      ? t('approval.ui.needDecisionOne', '1 needs a decision')
      : t('approval.ui.needDecision', '{count} need a decision', { count: String(pendingCount) });
  const items = approvals.map((approval) => ({
    key: `${approval.sessionId}:${approval.card.id}`,
    liveSource: liveSource && { ...liveSource, sessionId: approval.sessionId },
    card: approval.card,
    origin: approvalOrigin(approval.card, t),
    approval,
    ...(approval.error ? { error: approval.error } : {}),
    ...(onOpenSession && approval.card.sessionGone !== true
      ? { onOpenSession: () => onOpenSession(approval.sessionId) }
      : {}),
    ...(renderArtifact
      ? {
          renderArtifact: (path: string, card = approval.card, pinIndex = 0) =>
            renderArtifact(approval.sessionId, path, card, pinIndex),
        }
      : {}),
  }));
  const Shell = rows.length ? 'section' : Panel;
  return (
    <Shell
      data-testid="home-approvals"
      aria-label={title}
      className={
        rows.length
          ? 'flex min-w-0 flex-col rounded-xl border border-po-yellow/50 bg-po-panel'
          : 'flex min-w-0 flex-col gap-3 p-4'
      }
    >
      <div className={rows.length ? 'flex items-center gap-2 px-5 pt-4' : 'flex items-center gap-2'}>
        {rows.length > 0 && <ShieldIcon aria-hidden className="size-5 shrink-0 text-po-yellow" />}
        {!rows.length && <ShieldIcon aria-hidden className="size-5 shrink-0 text-po-dim" />}
        <h2
          ref={heading}
          tabIndex={-1}
          className={rows.length ? 'text-2xl font-semibold text-po-hi' : 'text-base font-semibold text-po-hi'}
        >
          {title}
        </h2>
        {rows.length || approvals.length > 0 ? (
          <Badge
            data-testid="home-approvals-actionable-count"
            aria-label={badgeLabel}
            className={rows.length ? 'bg-po-yellow text-po-panel' : ''}
          >
            {rows.length ? pendingCount : badgeLabel}
          </Badge>
        ) : null}
      </div>
      {rows.length > 0 && (
        <div className="divide-y">
          {rows.map((row) => (
            <div
              key={JSON.stringify([row.sessionId, row.card.id])}
              className="flex items-center justify-between gap-3 border-po-border px-5 py-4"
            >
              <div className="min-w-0 space-y-1 break-words text-sm">
                <p className="text-base font-medium text-po-hi">{row.card.title}</p>
                <p className="text-po-dim">
                  {[row.card.workspaceName, row.card.sessionName, row.card.source].filter(Boolean).join(' · ')}
                </p>
                {row.card.summary && row.card.summary !== row.card.title && (
                  <p className="line-clamp-2">{row.card.summary}</p>
                )}
              </div>
              <Button
                ref={reviewed === JSON.stringify([row.sessionId, row.card.id]) ? reviewButton : undefined}
                variant="primary"
                className="min-h-11"
                onClick={(event) => {
                  let list = event.currentTarget.parentElement;
                  while (list && !['auto', 'scroll'].includes(getComputedStyle(list).overflowY))
                    list = list.parentElement;
                  if (list) checkpoint.current = { list, top: list.scrollTop };
                  attention?.review(row);
                }}
              >
                {t('approval.ui.reviewRequest', 'Review')}
              </Button>
            </div>
          ))}
        </div>
      )}
      {status ? (
        <p role="status" className="text-sm text-po-dim">
          {status}
        </p>
      ) : null}
      {focus ? (
        <Button className="min-h-11" ref={backButton} variant="outline" onClick={focus.back}>
          {t('approval.ui.backHome', 'Back to Home')}
        </Button>
      ) : null}
      {approvals.length === 0 ? (
        <div className="flex flex-col gap-2">
          {offline ? (
            <div
              role="status"
              data-testid="home-approvals-offline"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-border bg-po-bg px-3 py-2 text-sm text-po-dim"
            >
              <span>{t('approval.ui.offlineEmpty', 'Offline. Reconnect to load approval requests.')}</span>
              {onRetry ? (
                <Button size="sm" variant="outline" onClick={focus?.retry ?? onRetry}>
                  {t('approval.ui.retry', 'Retry')}
                </Button>
              ) : null}
            </div>
          ) : snapshotError ? (
            <div
              role="alert"
              data-testid="home-approvals-refresh-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-border bg-po-bg px-3 py-2 text-sm text-po-red"
            >
              <span>{t('approval.ui.couldNotRefresh', 'Could not refresh')}</span>
              {onRetry ? (
                <Button size="sm" variant="outline" onClick={focus?.retry ?? onRetry}>
                  {t('approval.ui.retry', 'Retry')}
                </Button>
              ) : null}
            </div>
          ) : null}
          {lastOutcome ? (
            <p
              role="status"
              data-testid="home-approvals-last-outcome"
              className="rounded-md bg-po-tint-green px-3 py-2 text-sm font-medium text-po-green"
            >
              {lastOutcome}
            </p>
          ) : null}
        </div>
      ) : (
        <ApprovalQueue
          testId="home-approval-queue"
          waitingLabel={t('approval.ui.waiting', 'waiting')}
          items={items}
          offline={offline}
          {...(snapshotError ? { snapshotError } : {})}
          {...(onRetry ? { onRetry } : {})}
          onStatusNotice={handleStatusNotice}
          {...(startAt === undefined ? {} : { startAt })}
          {...(startCard ? { startCard } : {})}
          onDecide={({ approval }, decision, feedback, ...review) => onDecide(approval, decision, feedback, ...review)}
          onDismiss={({ approval }) => onDismiss(approval)}
        />
      )}
    </Shell>
  );
}
