import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import { useEffect, useState } from 'react';
import { Image, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import type { ApprovalEvidencePreview } from '../_lib/approvalActivityModel';
import { readApprovalEvidence } from '../_lib/approvalActivityStore.native';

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
      <Text accessibilityLiveRegion="polite" style={styles.meta}>
        {t('approval.ui.loadingEvidence', 'Loading pinned snapshot…')}
      </Text>
    );
  }

  if (!preview.ok) {
    return (
      <Text accessibilityRole="alert" style={[styles.meta, styles.error]}>
        {preview.message}
      </Text>
    );
  }

  const isImage = preview.encoding === 'base64' && preview.mimeType.startsWith('image/');

  return (
    <View style={styles.stack} testID="pinned-evidence-preview">
      <Text style={styles.meta}>
        {t('approval.ui.pinnedSnapshotMeta', 'Immutable snapshot · {bytes} bytes · sha256:{digest}', {
          bytes: String(preview.sizeBytes),
          digest: preview.sha256.slice(0, 12),
        })}
      </Text>
      {isImage ? (
        <Image
          source={{ uri: `data:${preview.mimeType};base64,${preview.content}` }}
          accessibilityLabel={preview.label}
          style={styles.image}
          resizeMode="contain"
        />
      ) : preview.encoding === 'utf8' ? (
        <ScrollView style={styles.well}>
          <Text selectable style={styles.mono}>
            {preview.content}
          </Text>
        </ScrollView>
      ) : (
        <Text style={styles.meta}>
          {t('approval.ui.binarySnapshot', 'Binary snapshot ({mimeType}, {bytes} bytes).', {
            mimeType: preview.mimeType,
            bytes: String(preview.sizeBytes),
          })}
        </Text>
      )}
      {preview.truncated ? (
        <Text style={styles.meta}>
          {t('approval.ui.snapshotTruncated', 'Preview truncated to keep Po responsive.')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(2) },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  error: { color: theme.colors.red },
  well: {
    maxHeight: 360,
    padding: theme.spacing(2),
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    color: theme.colors.hi,
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeightRelaxed.xs,
  },
  image: {
    width: '100%',
    height: 280,
    borderRadius: theme.borderRadius.sm,
  },
}));
