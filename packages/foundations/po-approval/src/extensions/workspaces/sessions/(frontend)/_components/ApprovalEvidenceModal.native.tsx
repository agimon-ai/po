import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronLeftIcon,
  ChevronRightIcon,
  fontOf,
  Sheet,
  SheetContent,
  SheetFooter,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import { readApprovalEvidence } from '../_lib/approvalActivityStore.native';
import { evidenceItems, loadEvidenceBody, type ReadEvidence } from './approvalViewerModel';
import { EvidencePreviewView, type EvidencePreviewBody } from './EvidencePreviewView.native';

export interface ApprovalEvidenceModalProps {
  readonly sessionId: string;
  readonly card: ApprovalCardWire;
  /** The listed file the person tapped; the viewer starts there. */
  readonly startPath: string;
  readonly onClose: () => void;
  /** The host's isolated HTML renderer for HTML evidence. */
  readonly renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  /** Tests only: the evidence reader. */
  readonly read?: ReadEvidence;
}

/**
 * Full-screen viewer for a card's pinned evidence: one file at a time with "2 of 3" navigation, images that zoom,
 * and HTML rendered scriptless. Decisions stay on the card; "Back to request" returns to it.
 */
export function ApprovalEvidenceModal({
  sessionId,
  card,
  startPath,
  onClose,
  renderFilePreview,
  read = readApprovalEvidence,
}: ApprovalEvidenceModalProps) {
  const t = useT();
  const items = evidenceItems(card);
  const [position, setPosition] = useState(() =>
    Math.max(
      0,
      items.findIndex((item) => item.path === startPath),
    ),
  );
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; body: EvidencePreviewBody }>();
  const index = Math.min(position, Math.max(0, items.length - 1));
  const item = items[index];
  const key = item ? `${card.id}:${card.revision}:${item.path}:${attempt}` : '';
  useEffect(() => {
    if (!item) return;
    let cancelled = false;
    void loadEvidenceBody(read, sessionId, card, item, t).then((body) => {
      if (!cancelled) setLoaded({ key, body });
    });
    return () => {
      cancelled = true;
    };
    // The key names the card revision, the file and the retry; the rest is stable for one key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const body: EvidencePreviewBody = loaded?.key === key ? loaded.body : { kind: 'loading' };
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        footer={
          <SheetFooter>
            <Button variant="outline" size="card" testID="approval-evidence-back" onPress={onClose}>
              {t('approval.evidence.backToRequest', 'Back to request')}
            </Button>
          </SheetFooter>
        }
      >
        <ApprovalEvidenceViewer
          label={item?.label ?? t('approval.ui.files', 'Files to check')}
          index={index}
          count={items.length}
          body={body}
          onMove={setPosition}
          {...(renderFilePreview ? { renderFilePreview } : {})}
          {...(body.kind === 'failed' && item?.pinIndex !== undefined
            ? { onRetry: () => setAttempt((n) => n + 1) }
            : {})}
        />
      </SheetContent>
    </Sheet>
  );
}

export interface ApprovalEvidenceViewerProps {
  readonly label: string;
  /** Zero-based position among the card's listed files. */
  readonly index: number;
  readonly count: number;
  readonly body: EvidencePreviewBody;
  readonly onMove: (index: number) => void;
  readonly onRetry?: () => void;
  readonly renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
}

/** Presentational body of the evidence viewer: the file name, "2 of 3" navigation and the snapshot. */
export function ApprovalEvidenceViewer({
  label,
  index,
  count,
  body,
  onMove,
  onRetry,
  renderFilePreview,
}: ApprovalEvidenceViewerProps) {
  const t = useT();
  return (
    <View>
      <View style={styles.header}>
        <Text accessibilityRole="header" numberOfLines={2} style={styles.title}>
          {label}
        </Text>
        {count > 1 ? (
          <View style={styles.nav}>
            <Button
              variant="ghost"
              size="icon-md"
              style={styles.touch}
              testID="approval-evidence-previous"
              accessibilityLabel={t('approval.evidence.previous', 'Previous file')}
              disabled={index === 0}
              onPress={() => onMove(index - 1)}
            >
              <ChevronLeftIcon size={16} />
            </Button>
            <Text accessibilityLiveRegion="polite" testID="approval-evidence-position" style={styles.meta}>
              {t('approval.ui.neutralPosition', '{index} of {count}', { index: index + 1, count })}
            </Text>
            <Button
              variant="ghost"
              size="icon-md"
              style={styles.touch}
              testID="approval-evidence-next"
              accessibilityLabel={t('approval.evidence.next', 'Next file')}
              disabled={index === count - 1}
              onPress={() => onMove(index + 1)}
            >
              <ChevronRightIcon size={16} />
            </Button>
          </View>
        ) : null}
      </View>
      <EvidencePreviewView
        body={body}
        {...(renderFilePreview ? { renderFilePreview } : {})}
        {...(onRetry ? { onRetry } : {})}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(4), paddingTop: theme.spacing(2) },
  nav: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  touch: { minHeight: 44, minWidth: 44 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
