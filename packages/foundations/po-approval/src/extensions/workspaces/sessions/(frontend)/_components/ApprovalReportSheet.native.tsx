import { useT } from '@agimon-ai/po-core/native';
import { Button, Sheet, SheetContent, SheetFooter } from '@agimon-ai/po-native-components';
import { type ReactNode, useEffect, useState } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import { approvalStateLabel, pinnedReportRef } from '../_lib/approvalActivityModel';
import { readApprovalEvidence } from '../_lib/approvalActivityStore.native';
import { ApprovalReportView, type ApprovalReportBody } from './ApprovalReportView.native';
import { loadReportBody, type ReadEvidence } from './approvalViewerModel';

export interface ApprovalReportSheetProps {
  readonly sessionId: string;
  readonly card: ApprovalCardWire;
  readonly onClose: () => void;
  /** The host's isolated HTML renderer; reports always render with scripts off. */
  readonly renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  /** Tests only: the evidence reader. */
  readonly read?: ReadEvidence;
}

/**
 * Full-screen view of the card's pinned HTML report, read whole with its pinned CSS and images inlined under
 * the scriptless report policy. Decisions stay on the card; "Back to request" returns to it.
 */
export function ApprovalReportSheet({
  sessionId,
  card,
  onClose,
  renderFilePreview,
  read = readApprovalEvidence,
}: ApprovalReportSheetProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; body: ApprovalReportBody }>();
  const key = `${card.id}:${card.revision}:${attempt}`;
  useEffect(() => {
    let cancelled = false;
    void loadReportBody(read, sessionId, card, t).then((body) => {
      if (!cancelled) setLoaded({ key, body });
    });
    return () => {
      cancelled = true;
    };
    // The key names the card revision and the retry; the rest is stable for one key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const body: ApprovalReportBody = loaded?.key === key ? loaded.body : { kind: 'loading' };
  const pin = pinnedReportRef(card);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        scrollable={false}
        footer={
          <SheetFooter>
            <Button variant="outline" size="card" testID="approval-report-back" onPress={onClose}>
              {t('approval.evidence.backToRequest', 'Back to request')}
            </Button>
          </SheetFooter>
        }
      >
        <ApprovalReportView
          title={card.report?.label || card.title}
          path={pin?.path ?? card.report?.path ?? ''}
          {...(pin ? { sizeBytes: pin.sizeBytes, sha256: pin.sha256 } : {})}
          body={body}
          status={
            card.state === 'pending'
              ? { kind: 'pending' }
              : { kind: 'decided', label: approvalStateLabel(card.state, t) }
          }
          {...(renderFilePreview ? { renderFilePreview } : {})}
          {...(body.kind === 'failed' ? { onRetry: () => setAttempt((n) => n + 1) } : {})}
        />
      </SheetContent>
    </Sheet>
  );
}
