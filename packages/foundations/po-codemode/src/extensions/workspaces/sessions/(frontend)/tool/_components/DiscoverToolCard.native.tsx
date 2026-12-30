import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { discoverSummary, discoverToolName } from '../_lib/execToolView';

/** The discover tool's timeline item on native, as the web's: folded to what was asked for, open to what came back. */
export function DiscoverToolCard({ args, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={output !== ''}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={discoverToolName}>
            <View testID={`tool-call-${discoverToolName}`} style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.text]}>
                {discoverSummary(args, t)}
              </Text>
            </View>
          </MessageItemHeader>
          {expanded && output !== '' ? (
            <MessageItemBody testID={`tool-result-${discoverToolName}`}>
              <Text style={[styles.mono, isError ? styles.error : styles.text]}>{output}</Text>
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  strong: { fontWeight: '600', color: theme.colors.hi },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
}));
