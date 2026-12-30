import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { findCallView } from '../_lib/builtinToolView';
import { ListingBody } from './ListingBody.native';

const LIMIT_KEY = 'resultLimitReached';
const LIMIT_UNIT = 'results';

/** The find tool's timeline item on native, as the web's: `pattern · path · N results` over Pi's listing lines. */
export function FindToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const view = findCallView(props.args, t);
  return (
    <MessageItem tone={toolTone({ running: props.running, isError: props.isError })} expandable>
      {({ expanded }) => (
        <>
          <MessageItemHeader title="find">
            <View testID="tool-call-find" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {view.primary}
              </Text>
              {view.details.length > 0 ? (
                <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.sans, styles.detail]}>
                  · {view.details.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            <ListingBody tool="find" limitKey={LIMIT_KEY} limitUnit={LIMIT_UNIT} expanded props={props} />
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
  // The pattern is what was asked, so it stays whole up to most of a phone row; the path
  // and count yield first, cut in the middle so the count at the end survives.
  primary: { flexShrink: 0, maxWidth: '60%', color: theme.colors.text },
  detail: { flexShrink: 1, color: theme.colors.faint },
}));
