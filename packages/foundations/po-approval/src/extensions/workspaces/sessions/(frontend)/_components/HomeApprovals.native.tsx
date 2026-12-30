import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, SectionLabel, ShieldIcon } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { actionableCount, approvalOrigin } from '../_lib/approvalActivityModel';
import { ApprovalQueue } from './ApprovalActivitySection.native';
import type { ApprovalViewerRequest } from './ApprovalActivitySection.types';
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
  renderEvidence,
  renderReport,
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
  const title = rows.length
    ? t('approval.ui.attention', 'Needs your approval')
    : focus?.status === 'resolved-elsewhere'
      ? t('approval.ui.resolved', 'Request resolved')
      : t('approval.ui.title', 'Approvals');
  const status =
    focus?.status === 'unavailable'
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
    ...(renderEvidence
      ? { renderEvidence: (request: ApprovalViewerRequest) => renderEvidence(approval.sessionId, request) }
      : {}),
    ...(renderReport
      ? { renderReport: (request: ApprovalViewerRequest) => renderReport(approval.sessionId, request) }
      : {}),
  }));
  return (
    <View style={[styles.section, rows.length > 0 && styles.panel]} accessibilityLabel={title}>
      <View style={styles.head}>
        {rows.length ? (
          <>
            <ShieldIcon size={20} color="yellow" />
            <Text accessibilityRole="header" style={styles.heading}>
              {title}
            </Text>
          </>
        ) : (
          <SectionLabel>{title}</SectionLabel>
        )}
        {rows.length || approvals.length > 0 ? (
          <Text
            style={rows.length ? styles.count : styles.quiet}
            testID="home-approvals-actionable-count"
            accessibilityLabel={badgeLabel}
          >
            {rows.length ? pendingCount : badgeLabel}
          </Text>
        ) : null}
      </View>
      {rows.map((row) => (
        <View key={JSON.stringify([row.sessionId, row.card.id])} style={styles.banner}>
          <View style={styles.description}>
            <Text style={styles.title}>{row.card.title}</Text>
            <Text style={styles.quiet}>
              {[row.card.workspaceName, row.card.sessionName, row.card.source].filter(Boolean).join(' · ')}
            </Text>
            {row.card.summary && row.card.summary !== row.card.title ? (
              <Text numberOfLines={2} style={styles.quiet}>
                {row.card.summary}
              </Text>
            ) : null}
          </View>
          <Button variant="primary" onPress={() => attention?.review(row)}>
            {t('approval.ui.reviewRequest', 'Review')}
          </Button>
        </View>
      ))}
      {status ? (
        <Text accessibilityLiveRegion="polite" style={styles.quiet}>
          {status}
        </Text>
      ) : null}
      {focus ? (
        <Button variant="outline" onPress={focus.back}>
          {t('approval.ui.backHome', 'Back to Home')}
        </Button>
      ) : null}
      {approvals.length === 0 ? (
        <View style={[styles.section, rows.length > 0 && styles.panel]}>
          {offline ? (
            <View style={styles.banner} testID="home-approvals-offline">
              <Text accessibilityLiveRegion="polite" style={styles.quiet}>
                {t('approval.ui.offlineEmpty', 'Offline. Reconnect to load approval requests.')}
              </Text>
              {onRetry ? (
                <Button variant="outline" size="sm" onPress={onRetry}>
                  {t('approval.ui.retry', 'Retry')}
                </Button>
              ) : null}
            </View>
          ) : snapshotError ? (
            <View style={styles.banner} testID="home-approvals-refresh-error">
              <Text accessibilityRole="alert" style={[styles.quiet, styles.error]}>
                {t('approval.ui.couldNotRefresh', 'Could not refresh')}
              </Text>
              {onRetry ? (
                <Button variant="outline" size="sm" onPress={onRetry}>
                  {t('approval.ui.retry', 'Retry')}
                </Button>
              ) : null}
            </View>
          ) : null}
          {lastOutcome ? (
            <Text accessibilityLiveRegion="polite" testID="home-approvals-last-outcome" style={styles.outcome}>
              {lastOutcome}
            </Text>
          ) : null}
        </View>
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
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  panel: {
    borderColor: theme.colors.yellow,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
    padding: theme.spacing(3),
  },
  heading: { flexShrink: 1, color: theme.colors.hi, fontSize: theme.fontSize.lg, fontWeight: '600' },
  count: {
    backgroundColor: theme.colors.yellow,
    color: theme.colors.panel,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing(2),
    fontWeight: '600',
  },
  description: { flex: 1, gap: theme.spacing(1) },
  title: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.hi },
  section: { gap: theme.spacing(2) },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    justifyContent: 'space-between',
    paddingRight: theme.spacing(1),
  },
  quiet: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  error: { color: theme.colors.red },
  banner: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingTop: theme.spacing(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
  },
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
}));
