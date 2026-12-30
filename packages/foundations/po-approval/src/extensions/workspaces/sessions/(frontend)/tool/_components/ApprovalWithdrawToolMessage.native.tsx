import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { approvalWithdrawView } from '../_lib/approvalWithdrawView';

/** The approval_withdraw tool's timeline item on native, as the web's: id and outcome, then the tool's sentence. */
export function ApprovalWithdrawToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const view = approvalWithdrawView(args, result, output);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          <MessageItemHeader title="approval_withdraw">
            <View testID="tool-call-approval_withdraw" style={styles.summary}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={styles.id}>
                {view.approvalId}
              </Text>
              {view.outcome !== undefined ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  ·{' '}
                  {view.outcome === 'withdrawn'
                    ? t('approval.ui.withdrawn', 'withdrawn')
                    : t('approval.ui.notPending', 'not pending')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody testID="tool-result-approval_withdraw">
              <Text selectable style={[styles.sans, styles.error]}>
                {view.message}
              </Text>
            </MessageItemBody>
          ) : result === null || view.message.length === 0 ? null : (
            <MessageItemBody testID="tool-result-approval_withdraw">
              <Text selectable style={[styles.sans, styles.message]}>
                {view.message}
              </Text>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // Wraps rather than cuts: beside the long tool name a phone row cannot hold the id and the
  // outcome, so the outcome drops to a second line only when it has no room.
  summary: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: theme.spacing(2),
    minWidth: 0,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  id: {
    // Whole up to the row's width; only an id longer than the row itself cuts, in the middle.
    flexShrink: 1,
    maxWidth: '100%',
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
  },
  detail: { flexShrink: 0, color: theme.colors.faint },
  message: { color: theme.colors.text },
  error: { color: theme.colors.red },
}));
