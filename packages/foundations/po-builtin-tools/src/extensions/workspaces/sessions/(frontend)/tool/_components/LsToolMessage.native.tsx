import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { lsCallView } from '../_lib/builtinToolView';
import { ListingBody } from './ListingBody.native';

const LIMIT_KEY = 'entryLimitReached';
const LIMIT_UNIT = 'entries';

/** The ls tool's timeline item on native, as the web's: `path · N entries` over Pi's listing lines. */
export function LsToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const view = lsCallView(props.args, t);
  return (
    <MessageItem tone={toolTone({ running: props.running, isError: props.isError })} expandable>
      {({ expanded }) => (
        <>
          <MessageItemHeader title="ls">
            <View testID="tool-call-ls" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {view.primary}
              </Text>
              {view.details.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  · {view.details.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            <ListingBody tool="ls" limitKey={LIMIT_KEY} limitUnit={LIMIT_UNIT} expanded props={props} />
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
  primary: { flexShrink: 1, color: theme.colors.text },
  detail: { flexShrink: 0, color: theme.colors.faint },
}));
