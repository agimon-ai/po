import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { computerActionCallParts, computerToolTitle } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody.native';

/**
 * The computer_action tool's timeline item on native, as the web's: the action
 * and the element it targets in the header, the outcome's first lines beneath.
 */
export function ComputerActionToolCard(props: ToolMessageRenderProps) {
  const { toolName, args, running, isError } = props;
  const [kind, ...target] = computerActionCallParts(args);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={computerToolTitle(toolName)}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              {kind === undefined ? null : (
                <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                  {kind}
                </Text>
              )}
              {target.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  {target.join(' ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          <ComputerResultBody props={props} expanded={expanded} />
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minWidth: 0,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  // The action is what Po did, so it stays whole; the element it targeted yields first.
  primary: { flexShrink: 0, maxWidth: '45%', color: theme.colors.text },
  detail: { flexShrink: 1, color: theme.colors.dim },
}));
