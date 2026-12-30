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

import { networkGroupBadge, networkSummary } from '../_lib/networkActivity';

/** A network.send, network.ask or network.reply recorded inside an exec. Collapsed to its summary; the body is the result text. */
export function NetworkToolMessage({ args, result, output, running, isError, toolName }: ToolMessageRenderProps) {
  const t = useT();
  const lines = resultTextLines(result, output);
  const summary = networkSummary(toolName, args, result);
  const groupBadge = networkGroupBadge(result);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={lines.length > 0}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="network">
            <View testID="tool-call-network" style={styles.summary}>
              <Text numberOfLines={1} style={styles.primary}>
                {summary}
              </Text>
              {groupBadge ? (
                <Text testID="tool-call-network-group" numberOfLines={1} style={styles.group}>
                  {groupBadge}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-network" style={styles.body}>
              {running ? (
                <MessageItemStatus tone="running">{t('session.ui.working', 'working')}</MessageItemStatus>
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
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), minWidth: 0 },
  primary: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
  },
  group: {
    flexShrink: 0,
    maxWidth: 120,
    overflow: 'hidden',
    borderRadius: 4,
    backgroundColor: theme.colors.rail,
    paddingHorizontal: theme.spacing(1.5),
    paddingVertical: 2,
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
  },
  body: { gap: theme.spacing(1) },
  dim: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
  error: { color: theme.colors.red, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
}));
