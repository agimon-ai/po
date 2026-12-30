import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  HashlineLines,
  hashlineBody,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { grepCallView } from '../_lib/grepToolView';

/**
 * The grep tool's timeline item on native, as the web's GrepToolMessage: the
 * call summary in the header and, once expanded, the anchored matches with a
 * line-number gutter, or the tool's message in red when the search failed.
 */
export function GrepToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const view = grepCallView(args, t);
  const body = result === null || isError ? null : hashlineBody(result, output, 'grep', true);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded={false}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
          <MessageItemHeader title="grep">
            <View testID="tool-call-grep" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.pattern]}>
                {view.pattern}
              </Text>
              {view.details.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  · {view.details.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            isError ? (
              <MessageItemBody testID="tool-result-grep">
                <MessageItemStatus tone="error">{t('grep.ui.failed', 'failed')}</MessageItemStatus>
                {resultTextLines(result, output).map((line, index) => (
                  <Text key={`${String(index)}-${line}`} selectable style={[styles.sans, styles.error]}>
                    {line}
                  </Text>
                ))}
              </MessageItemBody>
            ) : body === null ? (
              running ? (
                <MessageItemBody testID="tool-result-grep">
                  <MessageItemStatus tone="running">{t('grep.ui.running', 'running')}</MessageItemStatus>
                </MessageItemBody>
              ) : null
            ) : body.shown.length === 0 && body.notice === undefined ? null : (
              <MessageItemBody testID="tool-result-grep">
                <HashlineLines lines={body.shown} gutter={body.gutter} />
                {body.notice !== undefined ? <Text style={[styles.sans, styles.detail]}>{body.notice}</Text> : null}
              </MessageItemBody>
            )
          ) : null}
        </>
      )}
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
  // Both shrink: a phone is narrower than the web card, and a pattern cut to
  // nothing by a long path reads worse than both cut short.
  pattern: { flexShrink: 1, color: theme.colors.text },
  detail: { flexShrink: 1, color: theme.colors.faint },
  error: { color: theme.colors.red },
}));
