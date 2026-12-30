import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  EmptyState,
  ExternalLinkIcon,
  FolderIcon,
  LoadingState,
  RefreshIcon,
  ShieldIcon,
} from '@agimon-ai/po-web-components';

import { formatBytes } from '../_lib/approvalActivityModel';
import type { ApprovalReportBody, ApprovalReportStatus } from './ApprovalReportView.types';

export interface ApprovalReportViewProps {
  readonly title: string;
  readonly path: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly body: ApprovalReportBody;
  readonly status?: ApprovalReportStatus;
  /** Shown only in a live session where Author can open the file. */
  readonly onOpenInAuthor?: () => void;
  /** Shown only when the approval folder exists and the session is still around. */
  readonly onOpenFolder?: () => void;
  readonly onShowLatest?: () => void;
  readonly onRetry?: () => void;
}

/** Presentational full-height view of one immutable pinned HTML report. Props in, callbacks out. */
export function ApprovalReportView({
  title,
  path,
  sizeBytes,
  sha256,
  body,
  status = { kind: 'pending' },
  onOpenInAuthor,
  onOpenFolder,
  onShowLatest,
  onRetry,
}: ApprovalReportViewProps) {
  const t = useT();
  const meta = [sizeBytes === undefined ? undefined : formatBytes(sizeBytes), path].filter(Boolean).join(' · ');
  return (
    <section className="flex h-full min-h-0 w-full flex-1 flex-col bg-po-bg text-po-text" aria-label={title}>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-po-border bg-po-panel px-4 py-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="truncate text-lg font-semibold text-po-hi">{title}</h2>
          <div className="flex flex-wrap items-center gap-2 text-sm text-po-dim">
            <Badge tone="neutral">{t('approval.report.savedWhenRequested', 'Saved when requested')}</Badge>
            {status.kind === 'decided' ? <Badge tone="green">{status.label}</Badge> : null}
            <span className="min-w-0 truncate">{meta}</span>
          </div>
          {sha256 ? (
            <details className="text-sm text-po-dim">
              <summary className="inline-flex cursor-pointer items-center gap-1 text-po-dim hover:text-po-hi">
                <ShieldIcon className="size-3.5" />
                {t('approval.report.verified', 'Verified')}
              </summary>
              <p className="mt-1 break-all font-mono text-xs">sha256:{sha256}</p>
            </details>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenFolder ? (
            <Button variant="outline" size="sm" className="min-h-11 sm:min-h-7" onClick={onOpenFolder}>
              <FolderIcon className="size-4" />
              {t('approval.report.openFolder', 'Open folder')}
            </Button>
          ) : null}
          {onOpenInAuthor ? (
            <Button variant="outline" size="sm" className="min-h-11 sm:min-h-7" onClick={onOpenInAuthor}>
              <ExternalLinkIcon className="size-4" />
              {t('approval.report.openInAuthor', 'Open in Author')}
            </Button>
          ) : null}
        </div>
      </header>
      {status.kind === 'stale' ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-po-border bg-po-deep px-4 py-2 text-sm text-po-text"
        >
          <span>{t('approval.report.stale', 'This request changed while you were reading.')}</span>
          {onShowLatest ? (
            <Button variant="outline" size="sm" className="min-h-11 sm:min-h-7" onClick={onShowLatest}>
              <RefreshIcon className="size-4" />
              {t('approval.report.showLatest', 'Show latest')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {body.kind === 'ready' && body.omittedImages.length > 0 ? (
        <p role="status" className="border-b border-po-border bg-po-deep px-4 py-2 text-sm text-po-dim">
          {t(
            'approval.report.omittedImages',
            'Some images were left out to keep this report light. They are still in the approval folder.',
          )}
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">
        {body.kind === 'loading' ? (
          <LoadingState size="page" label={t('approval.report.loading', 'Loading report')} />
        ) : body.kind === 'ready' ? (
          <iframe
            title={title}
            sandbox=""
            srcDoc={body.html}
            className="h-full min-h-96 w-full flex-1 border-0 bg-po-panel"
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
      </div>
    </section>
  );
}
