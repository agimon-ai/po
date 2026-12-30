import { Badge, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { LineTone, ToolLine, WorkflowFact, WorkflowRow } from '../_lib/workflowToolRender';

/*
 * The pieces the workflow tool cards lay a parsed result out with on the
 * phone: the toned lines the web's MessageLines draws, and for a structured
 * result its key figure, labelled facts, compact rows with a status chip,
 * and a quiet note.
 */

export function WorkflowLines({ lines }: { lines: readonly ToolLine[] }) {
  return (
    <View style={styles.lines}>
      {lines.map((entry, index) => (
        <Text
          key={`${String(index)}-${entry.text}`}
          selectable
          style={[
            styles.sans,
            TONE_STYLE[entry.tone],
            entry.bold === true ? styles.bold : null,
            entry.indent === true ? styles.indent : null,
          ]}
        >
          {entry.text}
        </Text>
      ))}
    </View>
  );
}

/** The key figure of a result, with its status chip beside it when it has one. */
export function WorkflowHeadline({ text, chip }: { text: string; chip?: WorkflowRow['chip'] }) {
  return (
    <View style={styles.headline}>
      {text.length > 0 ? (
        <Text numberOfLines={1} style={[styles.sans, styles.bold, styles.hi, styles.headlineText]}>
          {text}
        </Text>
      ) : null}
      {chip !== undefined ? (
        <Badge tone={chip.tone} size="xs">
          {chip.label}
        </Badge>
      ) : null}
    </View>
  );
}

/** Labelled figures, each label over its value, wrapping across the row. */
export function WorkflowFacts({ facts }: { facts: readonly WorkflowFact[] }) {
  if (facts.length === 0) return null;
  return (
    <View style={styles.facts}>
      {facts.map((fact) => (
        <View key={fact.label} style={styles.fact}>
          <Text style={styles.label}>{fact.label}</Text>
          <Text selectable numberOfLines={1} ellipsizeMode="middle" style={[styles.mono, styles.text]}>
            {fact.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A titled compact list: one row per item, the title and chip on a line, the detail quiet below. */
export function WorkflowRows({ title, rows }: { title?: string; rows: readonly WorkflowRow[] }) {
  if (rows.length === 0) return null;
  return (
    <View style={styles.section}>
      {title !== undefined ? <Text style={styles.label}>{title}</Text> : null}
      {rows.map((row) => (
        <View key={row.key} style={styles.row}>
          <View style={styles.rowLine}>
            <Text numberOfLines={1} style={[styles.sans, styles.text, styles.rowTitle]}>
              {row.title}
            </Text>
            {row.chip !== undefined ? (
              <Badge tone={row.chip.tone} size="xs">
                {row.chip.label}
              </Badge>
            ) : null}
          </View>
          {row.detail !== undefined ? (
            <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.small, styles.faint]}>
              {row.detail}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function WorkflowNote({ children }: { children: string }) {
  return <Text style={[styles.small, styles.faint]}>{children}</Text>;
}

/** A failure reason, alone in red: the card's edge and icon already say it failed. */
export function WorkflowReason({ children }: { children: string }) {
  return (
    <Text selectable style={[styles.sans, styles.error]}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  lines: { gap: theme.spacing(0.5) },
  headline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  headlineText: { flexShrink: 1 },
  facts: { flexDirection: 'row', flexWrap: 'wrap', columnGap: theme.spacing(5), rowGap: theme.spacing(2) },
  fact: { gap: theme.spacing(0.5), maxWidth: '100%' },
  section: { gap: theme.spacing(2) },
  row: { gap: theme.spacing(0.5) },
  rowLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  rowTitle: { flexShrink: 1 },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.semibold,
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
  bold: { fontWeight: theme.fontWeight.semibold },
  indent: { paddingLeft: theme.spacing(4) },
  error: { color: theme.colors.red },
  hi: { color: theme.colors.hi },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  faint: { color: theme.colors.faint },
  success: { color: theme.colors.green },
  warning: { color: theme.colors.yellow },
  accent: { color: theme.colors.blue },
}));

/** The line tones of the web's MessageLines, drawn with the same theme tokens. */
const TONE_STYLE: Readonly<Record<LineTone, object>> = {
  hi: styles.hi,
  text: styles.text,
  dim: styles.dim,
  muted: styles.faint,
  success: styles.success,
  error: styles.error,
  warning: styles.warning,
  accent: styles.accent,
};
