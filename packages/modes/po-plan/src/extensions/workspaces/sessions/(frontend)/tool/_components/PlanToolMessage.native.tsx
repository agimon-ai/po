import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  type LineTone,
  planCallSummary,
  planFailureReason,
  planResultLines,
  type ToolLine,
} from '../_lib/planToolRender';

/**
 * The plan tools' timeline item on native, as the web's: the plan action as
 * the title, the issue and what the packet carries beside it on one line, and
 * the outcome line in the body (shown collapsed too, as the web does), with
 * the recorded evidence or the Fable draft once expanded. A failure shows only the tool's reason; the edge and icon say it failed.
 */
export function PlanToolMessage({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const summary = planCallSummary(toolName, args);
  const collapsed = planResultLines(toolName, args, result, { expanded: false, isError, isPartial: running });
  const full = planResultLines(toolName, args, result, { expanded: true, isError, isPartial: running });
  const reason = isError ? planFailureReason(result) : '';
  // The issue is what the call is about, so it leads; the counts are the detail that yields first.
  const primary = summary.detail;
  const secondary = summary.metadata;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={!isError && full.length > collapsed.length}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={summary.action}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              {primary !== undefined ? (
                <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                  {primary}
                </Text>
              ) : null}
              {secondary.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.secondary]}>
                  {primary !== undefined ? `· ${secondary.join(' · ')}` : secondary.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {isError ? (
            reason.length > 0 ? (
              <MessageItemBody testID={`tool-result-${toolName}`}>
                <Text selectable style={[styles.sans, styles.error]}>
                  {reason}
                </Text>
              </MessageItemBody>
            ) : null
          ) : expanded && toolName === 'record_debug_evidence' && full.length > 1 ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <EvidenceBody lines={full} />
            </MessageItemBody>
          ) : (expanded ? full : collapsed).length > 0 ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <View style={styles.lines}>
                {(expanded ? full : collapsed).map((entry, index) => (
                  <ToneLine key={`${String(index)}-${entry.text}`} entry={entry} />
                ))}
              </View>
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

function ToneLine({ entry }: { entry: ToolLine }) {
  return (
    <Text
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
  );
}

interface EvidenceGroup {
  label: string;
  values: string[];
}

/*
 * The shared lines name each evidence field in `label`, carry list labels as
 * bold lines, and list items as indented lines; the phone regroups them so
 * every label sits in one style above its values.
 */
function evidenceGroups(lines: readonly ToolLine[]): EvidenceGroup[] {
  const groups: EvidenceGroup[] = [];
  for (const entry of lines) {
    if (entry.bold === true) groups.push({ label: entry.text, values: [] });
    else if (entry.indent === true && groups.length > 0) groups[groups.length - 1]?.values.push(entry.text);
    else if (entry.label !== undefined)
      groups.push({ label: entry.label, values: [entry.text.slice(entry.label.length).trimStart()] });
    else groups.push({ label: entry.text, values: [] });
  }
  return groups;
}

/** The expanded evidence: the outcome line, then each label over its values, set apart from the outcome. */
function EvidenceBody({ lines }: { lines: readonly ToolLine[] }) {
  const [status, ...facts] = lines;
  return (
    <View style={styles.evidence}>
      {status !== undefined ? <ToneLine entry={status} /> : null}
      <View style={styles.facts}>
        {evidenceGroups(facts).map((group) => (
          <View key={group.label} style={styles.group}>
            <Text style={styles.label}>{group.label}</Text>
            {group.values.map((value, index) => (
              <Text key={`${String(index)}-${value}`} selectable style={[styles.sans, styles.text]}>
                {value}
              </Text>
            ))}
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // One line on the title's row: the issue stays whole up to most of the row, the counts truncate first.
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  primary: { flexShrink: 0, maxWidth: '70%', color: theme.colors.text },
  secondary: { flexShrink: 1, color: theme.colors.faint },
  lines: { gap: theme.spacing(0.5) },
  evidence: { gap: theme.spacing(3) },
  facts: {
    gap: theme.spacing(3),
    paddingTop: theme.spacing(3),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
  group: { gap: theme.spacing(0.5) },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.dim,
  },
  bold: { fontWeight: theme.fontWeight.semibold },
  indent: { paddingLeft: theme.spacing(4) },
  error: { color: theme.colors.red },
  hi: { color: theme.colors.hi },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  muted: { color: theme.colors.faint },
  success: { color: theme.colors.green },
  warning: { color: theme.colors.yellow },
  accent: { color: theme.colors.blue },
}));

/** The line tones of the web's MessageLines, drawn with the same theme tokens. */
const TONE_STYLE: Readonly<Record<LineTone, object>> = {
  hi: styles.hi,
  text: styles.text,
  dim: styles.dim,
  muted: styles.muted,
  success: styles.success,
  error: styles.error,
  warning: styles.warning,
  accent: styles.accent,
};
