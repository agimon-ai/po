import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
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

import { memorySummary } from '../_lib/memoryActivity';

/** A memory.write or memory.forget recorded inside an exec. Collapsed to its summary; the body is the result text. */
export function MemoryToolMessage({ args, result, output, running, isError, toolName }: ToolMessageRenderProps) {
  const t = useT();
  const lines = resultTextLines(result, output);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={lines.length > 0}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="memory">
            <View testID="tool-call-memory" style={styles.summary}>
              <Text numberOfLines={1} style={styles.primary}>
                {memorySummary(toolName, args, t)}
              </Text>
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-memory" style={styles.body}>
              {running ? (
                <MessageItemStatus tone="running">{t('profile.ui.working', 'working')}</MessageItemStatus>
              ) : null}
              {lines.map((line, index) => (
                <Text key={`${String(index)}-${line}`} selectable style={isError ? styles.error : styles.dim}>
                  {line}
                </Text>
              ))}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  primary: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
  },
  body: { gap: theme.spacing(1) },
  dim: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
  error: { color: theme.colors.red, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
}));
