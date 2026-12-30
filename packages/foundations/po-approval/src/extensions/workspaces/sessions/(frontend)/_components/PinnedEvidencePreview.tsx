import { useT } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import type { ApprovalEvidencePreview } from '../_lib/approvalActivityModel';
import { readApprovalEvidence } from '../_lib/approvalActivityStore';

export interface PinnedEvidencePreviewProps {
  readonly sessionId: string;
  readonly card: ApprovalCardWire;
  readonly pinIndex: number;
}

/** Dormant-safe immutable pinned evidence viewer backed by the host-level global evidence method. */
export function PinnedEvidencePreview({ sessionId, card, pinIndex }: PinnedEvidencePreviewProps) {
  const t = useT();
  const [preview, setPreview] = useState<ApprovalEvidencePreview | 'loading'>('loading');

  useEffect(() => {
    let cancelled = false;
    setPreview('loading');
    void readApprovalEvidence(sessionId, card.id, card.revision, pinIndex).then((result) => {
      if (!cancelled) setPreview(result);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, card.id, card.revision, pinIndex]);

  if (preview === 'loading') {
    return (
      <p role="status" className="p-4 text-sm text-po-dim">
        {t('approval.ui.loadingEvidence', 'Loading pinned snapshot…')}
      </p>
    );
  }

  if (!preview.ok) {
    return (
      <p role="alert" className="p-4 text-sm text-po-red">
        {preview.message}
      </p>
    );
  }

  const isImage = preview.encoding === 'base64' && preview.mimeType.startsWith('image/');

  return (
    <div className="flex flex-col gap-2 p-4" data-testid="pinned-evidence-preview">
      <p className="text-xs text-po-dim">
        {t('approval.ui.pinnedSnapshotMeta', 'Immutable snapshot · {bytes} bytes · sha256:{digest}', {
          bytes: String(preview.sizeBytes),
          digest: preview.sha256.slice(0, 12),
        })}
      </p>
      {isImage ? (
        <img
          src={`data:${preview.mimeType};base64,${preview.content}`}
          alt={preview.label}
          className="max-h-96 rounded-md border border-po-border object-contain"
        />
      ) : preview.encoding === 'utf8' ? (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-po-border bg-po-bg p-3 font-mono text-xs text-po-hi">
          {preview.content}
        </pre>
      ) : (
        <p className="text-sm text-po-dim">
          {t('approval.ui.binarySnapshot', 'Binary snapshot ({mimeType}, {bytes} bytes).', {
            mimeType: preview.mimeType,
            bytes: String(preview.sizeBytes),
          })}
        </p>
      )}
      {preview.truncated ? (
        <p className="text-xs text-po-dim">
          {t('approval.ui.snapshotTruncated', 'Preview truncated to keep Po responsive.')}
        </p>
      ) : null}
    </div>
  );
}
