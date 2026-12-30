import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { computerExecCallSummary, computerExecPathParts } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody.native';

/**
 * The computer_exec tool's timeline item on native, as the web's: the script
 * path in the header, the run's first lines beneath it.
 */
export function ComputerExecToolCard(props: ToolMessageRenderProps) {
  const { toolName, args, running, isError } = props;
  const path = computerExecPathParts(computerExecCallSummary(args));
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              {/* A long path loses its folder first, so the script name stays readable. */}
              {path.folder.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.folder]}>
                  {path.folder}
                </Text>
              ) : null}
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {path.name}
              </Text>
            </View>
          </MessageItemHeader>
          <ComputerResultBody props={props} expanded={expanded} />
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  folder: { flexShrink: 1, minWidth: 0, color: theme.colors.dim },
  primary: { flexShrink: 0, maxWidth: '100%', color: theme.colors.text },
}));
