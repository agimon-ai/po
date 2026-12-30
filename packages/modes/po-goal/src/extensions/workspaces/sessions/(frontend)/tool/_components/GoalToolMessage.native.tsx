import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { goalCallSummary, goalResultLines, goalReviewSummary, type ToolLine } from '../_lib/goalToolRender';

function lineStyle(tone: ToolLine['tone']) {
  if (tone === 'error') return styles.error;
  if (tone === 'success' || tone === 'text') return styles.text;
  return styles.dim;
}

/** The goal tools' timeline item on native, as the web's: complete or blocked in the header, the outcome in the body. */
export function GoalToolMessage({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const summary = goalCallSummary(toolName, args);
  const collapsed = goalResultLines(toolName, args, result, { expanded: false, isError, isPartial: running });
  const full = goalResultLines(toolName, args, result, { expanded: true, isError, isPartial: running });
  const review = running ? undefined : goalReviewSummary(toolName, result, isError);
  const expandable = full.length > collapsed.length || full.some((item, index) => item.text !== collapsed[index]?.text);
  return (
    <MessageItem tone={toolTone({ running, isError: isError || review?.rejected === true })} expandable={expandable}>
      {({ expanded }) => {
        const lines = expanded ? full : collapsed;
        return (
          <>
            <MessageItemHeader title={toolName}>
              <View testID={`tool-call-${toolName}`} style={styles.summary}>
                <Text numberOfLines={1} style={[styles.sans, styles.strong]}>
                  {summary.action}
                </Text>
                {summary.detail ? (
                  <Text numberOfLines={1} style={[styles.sans, styles.dim]}>
                    {summary.detail}
                  </Text>
                ) : null}
                {summary.metadata.map((value) => (
                  <Text key={value} style={[styles.sans, styles.dim]}>
                    {`· ${value}`}
                  </Text>
                ))}
                {review?.score === undefined ? null : (
                  <Badge testID="tool-goal-score" tone={review.rejected ? 'yellow' : 'green'} size="xs">
                    {`${review.score}/10`}
                  </Badge>
                )}
                {review?.failedCriteria.map((id) => (
                  <Badge key={id} testID={`tool-goal-unmet-${id}`} tone="red" size="xs">
                    {/* no-untranslated-jsx: ignore - reviewer tag identifier matching the [unmet:cN] verdict syntax */}
                    {`unmet:${id}`}
                  </Badge>
                ))}
              </View>
            </MessageItemHeader>
            {lines.length > 0 ? (
              <MessageItemBody testID={`tool-result-${toolName}`}>
                {lines.map((line, index) => (
                  <Text key={index} style={[styles.sans, lineStyle(line.tone)]}>
                    {line.text}
                  </Text>
                ))}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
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
