import type { MessageContextCardRenderProps } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import { Badge, type BadgeTone, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../../generated/client.native';
import type { AuthorAnnotationViewStatus, AuthorCaptureView } from '../../../../../types/authorApi';
import { annotationStatusLabel, captureFileName } from '../_lib/authorAnnotationStatus';
import { authorFrontendLogger as authorLogger } from '../_lib/authorLogger';
import { authorMessageContextItems, type AuthorMessageContextItem } from '../_lib/authorMessageContext';

const STATUS_TONES: Record<AuthorAnnotationViewStatus, BadgeTone> = {
  open: 'neutral',
  addressed: 'green',
  unclear: 'yellow',
  impossible: 'red',
};
const POLL_MS = 4000;

export interface AuthorMessageContextCardViewProps {
  items: readonly AuthorMessageContextItem[];
}

/** Presentation only: one block per captured document, with live status chips once the ledger matches. */
export function AuthorMessageContextCardView({ items }: AuthorMessageContextCardViewProps) {
  const t = useT();
  return (
    <View style={s.card}>
      {items.map((item, index) => {
        const total = item.annotations.length;
        const first = item.annotations[0];
        return (
          <View key={`${item.path}\n${String(index)}`} style={s.item} testID="author-message-context">
            <View style={s.header}>
              <Text style={s.path} numberOfLines={1}>
                {captureFileName(item.path)}
              </Text>
              <Text style={s.pill}>
                {total === 1
                  ? t('author.ui.annotationCountOne', '{count} annotation', { count: total })
                  : t('author.ui.annotationCountMany', '{count} annotations', { count: total })}
              </Text>
            </View>
            {item.capture === undefined ? (
              <Text style={s.secondary}>
                {total === 1
                  ? t('author.ui.notesSentOne', '{count} note sent', { count: total })
                  : t('author.ui.notesSentMany', '{count} notes sent', { count: total })}
              </Text>
            ) : (
              <View style={s.chips}>
                {item.capture.annotations.map((annotation) => (
                  <Badge key={annotation.regionId} tone={STATUS_TONES[annotation.status]} size="xs">
                    {`(${String(annotation.ordinal)}) ${annotationStatusLabel(annotation.status, t)}`}
                  </Badge>
                ))}
              </View>
            )}
            {first === undefined ? null : (
              <Text style={s.body} numberOfLines={2}>
                <Text style={s.secondary}>({first.ordinal})</Text> {first.comment}
              </Text>
            )}
          </View>
        );
      })}
    </View>
  );
}

/** The message-context-card slot component; the host stack owns the tap and calls the contribution's open. */
export function AuthorMessageContextCard({ context }: MessageContextCardRenderProps) {
  const [captures, setCaptures] = useState<readonly AuthorCaptureView[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api.session(context.sessionId).annotations({ signal: controller.signal });
        if (!controller.signal.aborted && result.ok) setCaptures(result.data.captures);
      } catch (error) {
        // Calm fallback: no live status, so the card shows "N notes sent".
        if (!controller.signal.aborted) {
          authorLogger.warn('Author annotation status is unavailable.', error);
          setCaptures([]);
        }
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [context.sessionId]);
  return <AuthorMessageContextCardView items={authorMessageContextItems(context.body, captures)} />;
}

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  card: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
  },
  item: { gap: theme.spacing(2) },
  header: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: theme.spacing(3) },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1) },
  path: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
  },
  pill: {
    paddingHorizontal: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.full,
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
  body: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  secondary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
}));
