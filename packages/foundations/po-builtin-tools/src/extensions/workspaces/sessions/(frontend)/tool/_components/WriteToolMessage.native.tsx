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

import { resultText, type WriteCallView, writeCallView } from '../_lib/builtinToolView';

/** The numbered preview, coloured as the file it is about to become, as the web's WritePreview. */
function WritePreview({ view, path }: { view: WriteCallView; path: string }) {
  const spans = useSyntaxLines(view.preview.map((line) => line.text).join('\n'), { path });
  return (
    <View>
      {view.preview.map((line, index) => (
        <View key={line.number} style={styles.row}>
          <Text style={[styles.mono, styles.gutter]}>{String(line.number).padStart(view.gutter)}</Text>
          <SyntaxLine selectable spans={spans?.[index]} text={line.text} style={[styles.mono, styles.content]} />
        </View>
      ))}
    </View>
  );
}

/**
 * The write tool's timeline item on native, as the web's WriteToolMessage:
 * `path · N chars` in the header and, expanded, the numbered file content.
 * A failure shows the tool's message in red instead.
 */
export function WriteToolMessage({
  args,
  result,
  output,
  running,
  isError,
  fileTabFor,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const collapsed = writeCallView(args, false, t);
  const tab = fileTabFor(collapsed.path);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => {
        const view = expanded ? writeCallView(args, true, t) : collapsed;
        return (
          <>
            <MessageItemHeader title="write">
              <View testID="tool-call-write" style={styles.summary}>
                <ToolPathLink
                  path={view.path}
                  {...(tab === undefined ? {} : { onOpen: () => openTransientTab(tab) })}
                />
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  · {view.size}
                </Text>
              </View>
            </MessageItemHeader>
            {!expanded ? null : isError ? (
              <MessageItemBody testID="tool-result-write">
                <Text selectable style={[styles.sans, styles.error]}>
                  {resultText(result, output)}
                </Text>
              </MessageItemBody>
            ) : view.preview.length === 0 ? (
              running ? (
                <MessageItemBody testID="tool-result-write">
                  <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
                </MessageItemBody>
              ) : null
            ) : (
              <MessageItemBody testID="tool-result-write">
                <WritePreview view={view} path={view.path} />
                {view.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('builtin.ui.moreLines', '{count} more lines', { count: view.hidden })}
                  </MessageItemStatus>
                ) : null}
                {running ? (
                  <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
                ) : null}
              </MessageItemBody>
            )}
          </>
        );
      }}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  detail: { flexShrink: 0, color: theme.colors.faint },
  error: { color: theme.colors.red },
  row: { flexDirection: 'row', gap: theme.spacing(2) },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  gutter: { color: theme.colors.faint },
  content: { flex: 1, minWidth: 0, color: theme.colors.text },
}));
