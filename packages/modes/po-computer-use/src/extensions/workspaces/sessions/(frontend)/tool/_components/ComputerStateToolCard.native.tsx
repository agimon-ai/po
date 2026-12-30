import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { computerToolTitle } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody.native';

/**
 * The computer_state tool's timeline item on native, as the web's: the observed
 * window in the header, the observation's first lines beneath it.
 */
export function ComputerStateToolCard(props: ToolMessageRenderProps) {
  const { toolName, running, isError } = props;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={computerToolTitle(toolName)}>
            <View testID={`tool-call-${toolName}`} style={styles.summary} />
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
}));
