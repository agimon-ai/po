import { useT } from '@agimon-ai/po-core/web';
import { Button, EmptyState, ArrowUpRightIcon, LoadingState, ShieldIcon } from '@agimon-ai/po-web-components';

import { formatBytes } from '../_lib/approvalActivityModel';
import type { EvidencePreviewBody } from './EvidencePreviewView.types';

export interface EvidencePreviewViewProps {
  readonly body: EvidencePreviewBody;
  readonly onRetry?: () => void;
  /** Live session: open the snapshot in a workspace tab. */
  readonly onOpenInTab?: () => void;
  /** Home: open the snapshot full-viewport. */
  readonly onExpand?: () => void;
}

/** Presentational body of the pinned evidence Dialog. Props in, callbacks out. */
export function EvidencePreviewView({ body, onRetry, onOpenInTab, onExpand }: EvidencePreviewViewProps) {
  const t = useT();
  if (body.kind === 'loading')
    return <LoadingState size="panel" label={t('approval.ui.loadingPreview', 'Loading pinned snapshot')} />;
  if (body.kind === 'failed')
    return (
      <EmptyState
        size="panel"
        tone="error"
        title={t('approval.evidence.failedTitle', 'This snapshot could not be loaded')}
        description={body.message}
        {...(onRetry ? { action: { label: t('approval.ui.tryAgain', 'Try again'), onAction: onRetry } } : {})}
      />
    );
  const isHtml = body.encoding === 'utf8' && body.mimeType === 'text/html';
  const isImage = body.encoding === 'base64' && body.mimeType.startsWith('image/');
  return (
    <div className="flex flex-col gap-3 p-4" data-testid="pinned-evidence-preview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm text-po-dim">
          <span>
            {t('approval.evidence.meta', '{size} · Saved when requested', { size: formatBytes(body.sizeBytes) })}
          </span>
          <details>
            <summary className="inline-flex cursor-pointer items-center gap-1 hover:text-po-hi">
              <ShieldIcon className="size-3.5" />
              {t('approval.report.verified', 'Verified')}
            </summary>
            <p className="mt-1 break-all font-mono text-xs">sha256:{body.sha256}</p>
          </details>
        </div>
        {isHtml && (onOpenInTab || onExpand) ? (
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-7" onClick={onOpenInTab ?? onExpand}>
            <ArrowUpRightIcon className="size-4" />
            {onOpenInTab ? t('approval.evidence.openInTab', 'Open in tab') : t('approval.evidence.expand', 'Expand')}
          </Button>
        ) : null}
      </div>
      {isHtml ? (
        <iframe
          title={body.label}
          sandbox=""
          srcDoc={body.content}
          className="h-96 w-full rounded-md border border-po-border bg-po-panel"
        />
      ) : isImage ? (
        <img
          src={`data:${body.mimeType};base64,${body.content}`}
          alt={body.label}
          className="max-h-96 rounded-md border border-po-border object-contain"
        />
      ) : body.encoding === 'utf8' ? (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-po-border bg-po-deep p-3 font-mono text-sm text-po-hi">
          {body.content}
        </pre>
      ) : (
        <p className="text-sm text-po-dim">
          {t('approval.ui.unsupportedPreview', 'This file type cannot be previewed here.')}
        </p>
      )}
      {body.truncated ? (
        <p className="text-sm text-po-dim">
          {t('approval.ui.previewShortened', 'Preview shortened to keep Po responsive.')}
        </p>
      ) : null}
    </div>
  );
}
