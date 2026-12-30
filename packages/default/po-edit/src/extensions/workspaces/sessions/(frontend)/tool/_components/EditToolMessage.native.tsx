import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  SyntaxLine,
  ToolPathLink,
  toolTone,
  useSyntaxLines,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DiffMarker, type DiffRow, editCallView, editResultView, resultTextLines } from '../_lib/editToolView';

/**
 * The banded rows and the grammar over them, as the web's DiffRows: parsed as
 * one document, so a replaced line is seen twice and may colour oddly, and the
 * `+`/`-` wash stays underneath so what changed is still legible.
 */
function DiffRows({ rows, gutter, path }: { rows: readonly DiffRow[]; gutter: number; path: string }) {
  const spans = useSyntaxLines(rows.map((row) => row.content).join('\n'), { path });
  return (
    <View>
      {rows.map((row, index) => (
        <View key={`${String(index)}-${row.lineNumber}`} style={styles.row(row.marker)}>
          <Text style={[styles.mono, styles.gutter]}>{row.lineNumber.padStart(gutter)}</Text>
          <Text style={[styles.mono, styles.ink(row.marker)]}>{row.marker}</Text>
          <SyntaxLine
            selectable
            spans={spans?.[index]}
            text={row.content}
            style={[styles.mono, styles.content, styles.ink(row.marker)]}
          />
        </View>
      ))}
    </View>
  );
}

/**
 * The edit tool's timeline item on native, as the web's EditToolMessage:
 * `path · N ranges` in the header, the display diff banded by row in the body,
 * and the tool's message in red when the edit failed.
 */
export function EditToolMessage({
  args,
  result,
  output,
  running,
  isError,
  fileTabFor,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const call = editCallView(args, t);
  const tab = fileTabFor(call.path);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => {
        const view = !expanded || result === null || isError ? undefined : editResultView(result);
        return (
          <>
            {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
            <MessageItemHeader title="edit">
              <View testID="tool-call-edit" style={styles.summary}>
                <ToolPathLink
                  path={call.path}
                  {...(tab === undefined ? {} : { onOpen: () => openTransientTab(tab) })}
                />
                <Text numberOfLines={1} style={styles.detail}>
                  · {call.ranges}
                </Text>
              </View>
            </MessageItemHeader>
            {!expanded ? null : isError ? (
              <MessageItemBody testID="tool-result-edit">
                <MessageItemStatus tone="error">{t('edit.ui.failed', 'failed')}</MessageItemStatus>
                {resultTextLines(result, output).map((line, index) => (
                  <Text key={`${String(index)}-${line}`} selectable style={styles.error}>
                    {line}
                  </Text>
                ))}
              </MessageItemBody>
            ) : view === undefined ? (
              running ? (
                <MessageItemBody testID="tool-result-edit">
                  <MessageItemStatus tone="running">{t('edit.ui.running', 'running')}</MessageItemStatus>
                </MessageItemBody>
              ) : null
            ) : (
              <MessageItemBody testID="tool-result-edit">
                <DiffRows rows={view.rows} gutter={view.gutter} path={call.path} />
              </MessageItemBody>
            )}
          </>
        );
      }}
    </MessageItem>
  );
}

// Po carries a diff on the background the way Magit does: a green wash on
// added rows, a red wash on removed ones, and the foreground left to the text.
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  detail: {
    flexShrink: 0,
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  row: (marker: DiffMarker) => ({
    flexDirection: 'row',
    gap: theme.spacing(2),
    backgroundColor:
      marker === '+' ? theme.colors['tint-green'] : marker === '-' ? theme.colors['tint-red'] : undefined,
  }),
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  gutter: { color: theme.colors.faint },
  ink: (marker: DiffMarker) => ({
    color: marker === '+' ? theme.colors.green : marker === '-' ? theme.colors.red : theme.colors.dim,
  }),
  content: { flex: 1, minWidth: 0 },
}));
