import { useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  EmptyState,
  FilePreview,
  FolderIcon,
  fontOf,
  InfoStrip,
  LoadingState,
  ShieldIcon,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { formatBytes } from '../_lib/approvalActivityModel';
import type { ApprovalReportBody, ApprovalReportStatus } from './ApprovalReportView.types';

export type { ApprovalReportBody, ApprovalReportStatus } from './ApprovalReportView.types';

export interface ApprovalReportViewProps {
  readonly title: string;
  readonly path: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly body: ApprovalReportBody;
  readonly status?: ApprovalReportStatus;
  /** The host's isolated HTML renderer, passed straight to FilePreview. */
  readonly renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  readonly onOpenInAuthor?: () => void;
  readonly onOpenFolder?: () => void;
  readonly onShowLatest?: () => void;
  readonly onRetry?: () => void;
}

/** Presentational full-screen view of one immutable pinned HTML report. Props in, callbacks out. */
export function ApprovalReportView({
  title,
  path,
  sizeBytes,
  sha256,
  body,
  status = { kind: 'pending' },
  renderFilePreview,
  onOpenInAuthor,
  onOpenFolder,
  onShowLatest,
  onRetry,
}: ApprovalReportViewProps) {
  const t = useT();
  const [showDigest, setShowDigest] = useState(false);
  const meta = [sizeBytes === undefined ? undefined : formatBytes(sizeBytes), path].filter(Boolean).join(' · ');
  return (
    <View style={styles.screen} accessibilityLabel={title}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={2}>
          {title}
        </Text>
        <View style={styles.row}>
          <Badge tone="neutral">{t('approval.report.savedWhenRequested', 'Saved when requested')}</Badge>
          {status.kind === 'decided' ? <Badge tone="green">{status.label}</Badge> : null}
        </View>
        <Text style={styles.meta} numberOfLines={1}>
          {meta}
        </Text>
        {sha256 ? (
          <View style={styles.stack}>
            <Button variant="ghost" style={styles.start} onPress={() => setShowDigest((open) => !open)}>
              <ShieldIcon size={14} color="dim" />
              {t('approval.report.verified', 'Verified')}
            </Button>
            {showDigest ? <Text style={styles.digest}>sha256:{sha256}</Text> : null}
          </View>
        ) : null}
        {onOpenFolder || onOpenInAuthor ? (
          <View style={styles.row}>
            {onOpenFolder ? (
              <Button variant="outline" style={styles.touch} onPress={onOpenFolder}>
                <FolderIcon size={16} color="dim" />
                {t('approval.report.openFolder', 'Open folder')}
              </Button>
            ) : null}
            {onOpenInAuthor ? (
              <Button variant="outline" style={styles.touch} onPress={onOpenInAuthor}>
                {t('approval.report.openInAuthor', 'Open in Author')}
              </Button>
            ) : null}
          </View>
        ) : null}
      </View>
      {status.kind === 'stale' ? (
        <InfoStrip
          message={t('approval.report.stale', 'This request changed while you were reading.')}
          {...(onShowLatest
            ? { actionLabel: t('approval.report.showLatest', 'Show latest'), onAction: onShowLatest }
            : {})}
        />
      ) : null}
      {body.kind === 'ready' && body.omittedImages.length > 0 ? (
        <InfoStrip
          message={t(
            'approval.report.omittedImages',
            'Some images were left out to keep this report light. They are still in the approval folder.',
          )}
        />
      ) : null}
      <View style={styles.body}>
        {body.kind === 'loading' ? (
          <LoadingState size="page" label={t('approval.report.loading', 'Loading report')} />
        ) : body.kind === 'ready' ? (
          <FilePreview
            preview={{ path, content: body.html, mimeType: 'text/html' }}
            scopeKey={path}
            {...(renderFilePreview ? { renderFilePreview } : {})}
            onOpen={() => undefined}
          />
        ) : body.kind === 'too_large' ? (
          <EmptyState
            size="page"
            title={t('approval.report.tooLargeTitle', 'This report is too large to show here')}
            description={t(
              'approval.report.tooLargeDetail',
              'Reports over 2 MB stay saved with the request. Open it in Author to read it in full.',
            )}
            {...(onOpenInAuthor
              ? { action: { label: t('approval.report.openInAuthor', 'Open in Author'), onAction: onOpenInAuthor } }
              : {})}
          />
        ) : (
          <EmptyState
            size="page"
            tone="error"
            title={t('approval.report.failedTitle', 'The report could not be loaded')}
            description={body.message}
            {...(onRetry ? { action: { label: t('approval.ui.tryAgain', 'Try again'), onAction: onRetry } } : {})}
            {...(onOpenFolder
              ? {
                  secondaryAction: {
                    label: t('approval.report.openFolderCopy', 'Open folder copy'),
                    onAction: onOpenFolder,
                  },
                }
              : {})}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  stack: { gap: theme.spacing(1) },
  start: { alignSelf: 'flex-start', minHeight: 44 },
  touch: { minHeight: 44 },
  body: { flex: 1, padding: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  digest: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
}));
