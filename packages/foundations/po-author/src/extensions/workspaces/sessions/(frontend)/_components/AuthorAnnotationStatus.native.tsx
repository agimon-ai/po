import { useT } from '@agimon-ai/po-core/native';
import { Badge, type BadgeTone, fontOf, SectionLabel } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { AuthorAnnotationViewStatus, AuthorCaptureView } from '../../../../../types/authorApi';
import {
  annotationDetail,
  annotationStatusLabel,
  captureFileName,
  captureSummary,
} from '../_lib/authorAnnotationStatus';

const STATUS_TONES: Record<AuthorAnnotationViewStatus, BadgeTone> = {
  open: 'neutral',
  addressed: 'green',
  unclear: 'yellow',
  impossible: 'red',
};

export interface AuthorAnnotationStatusProps {
  captures: readonly AuthorCaptureView[];
  /** Set when the ledger could not be read; the list is then hidden. */
  error?: string;
  /** Region whose note starts revealed; stories use it to show the pressed state. */
  initialExpanded?: string;
}

/** Presentation only: per-capture summary and one status chip per annotation, the note on press. */
export function AuthorAnnotationStatus({ captures, error, initialExpanded }: AuthorAnnotationStatusProps) {
  const t = useT();
  const [expanded, setExpanded] = useState<string | undefined>(initialExpanded);
  return (
    <View style={s.content} testID="author-annotation-status">
      <SectionLabel>{t('author.ui.annotationStatus', 'Annotation status')}</SectionLabel>
      {error !== undefined ? (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      ) : captures.length === 0 ? (
        <Text style={s.secondary}>{t('author.ui.noAnnotationsSentYet', 'No annotations sent yet.')}</Text>
      ) : (
        captures.map((capture) => (
          <View key={capture.captureId} style={s.card} testID="author-capture-status">
            <View style={s.header}>
              <Text style={s.path} numberOfLines={1}>
                {captureFileName(capture.path)}
              </Text>
              <Text style={s.secondary}>{captureSummary(capture, t)}</Text>
            </View>
            {capture.annotations.map((annotation) => {
              const key = `${capture.captureId}\n${annotation.regionId}`;
              const open = expanded === key || expanded === annotation.regionId;
              const label = annotationStatusLabel(annotation.status, t);
              return (
                <View key={annotation.regionId} style={s.annotation}>
                  <View style={s.row}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={label}
                      accessibilityState={{ expanded: open }}
                      onPress={() => setExpanded(open ? undefined : key)}
                    >
                      <Badge tone={STATUS_TONES[annotation.status]} size="xs">
                        {label}
                      </Badge>
                    </Pressable>
                    <Text style={s.body}>
                      <Text style={s.secondary}>({annotation.ordinal})</Text> {annotation.comment}
                    </Text>
                  </View>
                  {open ? <Text style={s.detail}>{annotationDetail(annotation, t)}</Text> : null}
                </View>
              );
            })}
          </View>
        ))
      )}
    </View>
  );
}

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  content: { gap: theme.spacing(3) },
  card: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
  },
  header: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: theme.spacing(3) },
  annotation: { gap: theme.spacing(1) },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2) },
  path: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
  },
  body: {
    flex: 1,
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
  detail: {
    marginLeft: theme.spacing(1),
    paddingLeft: theme.spacing(2),
    borderLeftWidth: 1,
    borderLeftColor: theme.colors['border-soft'],
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
}));
