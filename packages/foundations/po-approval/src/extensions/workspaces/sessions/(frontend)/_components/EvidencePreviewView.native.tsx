import { useT } from '@agimon-ai/po-core/native';
import {
  ArrowUpRightIcon,
  Button,
  EmptyState,
  FilePreview,
  fontOf,
  LoadingState,
  ShieldIcon,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Image, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { formatBytes } from '../_lib/approvalActivityModel';
import type { EvidencePreviewBody } from './EvidencePreviewView.types';

export type { EvidencePreviewBody } from './EvidencePreviewView.types';

export interface EvidencePreviewViewProps {
  readonly body: EvidencePreviewBody;
  readonly renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  readonly onRetry?: () => void;
  readonly onOpenInTab?: () => void;
  readonly onExpand?: () => void;
}

/** Presentational body of the pinned evidence Sheet. Props in, callbacks out. */
export function EvidencePreviewView({
  body,
  renderFilePreview,
  onRetry,
  onOpenInTab,
  onExpand,
}: EvidencePreviewViewProps) {
  const t = useT();
  const [showDigest, setShowDigest] = useState(false);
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
  const open = onOpenInTab ?? onExpand;
  return (
    <View style={styles.frame} testID="pinned-evidence-preview">
      <Text style={styles.meta}>
        {t('approval.evidence.meta', '{size} · Saved when requested', { size: formatBytes(body.sizeBytes) })}
      </Text>
      <View style={styles.row}>
        <Button variant="ghost" style={styles.touch} onPress={() => setShowDigest((value) => !value)}>
          <ShieldIcon size={14} color="dim" />
          {t('approval.report.verified', 'Verified')}
        </Button>
        {isHtml && open ? (
          <Button variant="outline" style={styles.touch} onPress={open}>
            <ArrowUpRightIcon size={16} color="dim" />
            {onOpenInTab ? t('approval.evidence.openInTab', 'Open in tab') : t('approval.evidence.expand', 'Expand')}
          </Button>
        ) : null}
      </View>
      {showDigest ? <Text style={styles.digest}>sha256:{body.sha256}</Text> : null}
      {isHtml ? (
        <View style={styles.html}>
          <FilePreview
            preview={{ path: body.label, content: body.content, mimeType: 'text/html' }}
            scopeKey={body.label}
            {...(renderFilePreview ? { renderFilePreview } : {})}
            onOpen={() => undefined}
          />
        </View>
      ) : isImage ? (
        // Pinch to zoom on iOS; Android keeps the full-width image, with no extra dependency.
        <ScrollView
          testID="evidence-image-zoom"
          style={styles.zoom}
          contentContainerStyle={styles.zoomContent}
          maximumZoomScale={4}
          minimumZoomScale={1}
          bouncesZoom
          centerContent
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
        >
          <Image
            source={{ uri: `data:${body.mimeType};base64,${body.content}` }}
            accessibilityLabel={body.label}
            resizeMode="contain"
            style={styles.image}
          />
        </ScrollView>
      ) : body.encoding === 'utf8' ? (
        <ScrollView style={styles.textBox}>
          <Text selectable style={styles.code}>
            {body.content}
          </Text>
        </ScrollView>
      ) : (
        <Text style={styles.meta}>
          {t('approval.ui.unsupportedPreview', 'This file type cannot be previewed here.')}
        </Text>
      )}
      {body.truncated ? (
        <Text style={styles.meta}>{t('approval.ui.previewShortened', 'Preview shortened to keep Po responsive.')}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { gap: theme.spacing(3), padding: theme.spacing(4) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  touch: { minHeight: 44 },
  html: { minHeight: theme.spacing(90) },
  zoom: {
    width: '100%',
    height: theme.spacing(90),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  zoomContent: { flexGrow: 1, justifyContent: 'center' },
  image: {
    width: '100%',
    height: theme.spacing(90),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  textBox: {
    maxHeight: theme.spacing(90),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  code: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.hi },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  digest: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
}));
