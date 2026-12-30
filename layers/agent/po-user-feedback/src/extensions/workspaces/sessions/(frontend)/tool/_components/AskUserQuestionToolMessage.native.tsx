import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { ComponentRef } from 'react';
import { AccessibilityInfo, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { FeedbackCard } from '../../_components/FeedbackQueue.native';
import { matchesFeedbackAnchor } from '../../_lib/feedbackActivityModel';
import { presentation, useFeedbackActivity } from '../../_lib/feedbackActivityStore.native';
import { askCallSummary, askResultView } from '../_lib/askUserText';

export function AskUserQuestionToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const sessionId = props.sessionId ?? '';
  const inspect = props.toolInteraction === 'inspect';
  const activity = useFeedbackActivity(inspect ? null : props.sessionId);
  const card = inspect
    ? undefined
    : activity.cards.find((candidate) => matchesFeedbackAnchor(sessionId, candidate, props));
  const requestId = card?.id;
  const bridge = props.transcriptEntry;
  const headingRef = (node: ComponentRef<typeof Text> | null) => {
    if (requestId)
      bridge?.registerTarget?.(
        sessionId,
        requestId,
        node ? () => AccessibilityInfo.sendAccessibilityEvent(node, 'focus') : null,
      );
  };
  if (card) {
    const item = { ...presentation.item(sessionId, card), inline: true };
    return <FeedbackCard headingRef={headingRef} key={item.key} item={item} {...presentation.actions} />;
  }
  const details = props.result?.details;
  if (details && typeof details === 'object' && 'id' in details && typeof details.id === 'string')
    return (
      <MessageItemStatus tone="ok">
        {inspect
          ? t('userFeedback.ui.questionRecord', 'Question sent (read-only)')
          : t('userFeedback.ui.questionSent', 'Question sent')}
      </MessageItemStatus>
    );
  const summary = askCallSummary(props.args, t);
  const view = askResultView(props.result?.details, props.output);
  return (
    <MessageItem tone={toolTone(props)}>
      <MessageItemHeader
        title={props.toolName}
      >{`${summary.count}${summary.headers ? ` (${summary.headers})` : ''}`}</MessageItemHeader>
      <MessageItemBody testID="tool-result-ask_user_question">
        {props.running ? (
          <MessageItemStatus tone="running">{t('userFeedback.ui.running', 'running')}</MessageItemStatus>
        ) : view.kind === 'cancelled' ? (
          <MessageItemStatus tone="running">{t('userFeedback.ui.cancelled', 'cancelled')}</MessageItemStatus>
        ) : view.kind === 'answers' ? (
          view.answers.length === 0 ? (
            <MessageItemStatus tone="ok">{t('userFeedback.ui.submitted', 'submitted')}</MessageItemStatus>
          ) : (
            <View style={styles.answers}>
              {view.answers.map((answer, index) => (
                <Text key={`${String(index)}:${answer.question}`} style={styles.text}>
                  <Text style={styles.check}>✓ </Text>
                  <Text style={styles.question}>{answer.question}</Text>: {answer.answer}
                </Text>
              ))}
            </View>
          )
        ) : view.kind === 'voice' ? (
          <Text style={styles.text}>{view.prompt}</Text>
        ) : view.text ? (
          <Text
            style={[styles.text, props.isError && styles.error]}
            accessibilityRole={props.isError ? 'alert' : undefined}
          >
            {view.text}
          </Text>
        ) : (
          <MessageItemStatus tone={props.isError ? 'error' : 'ok'}>
            {props.isError ? t('userFeedback.ui.failed', 'failed') : t('userFeedback.ui.submitted', 'submitted')}
          </MessageItemStatus>
        )}
      </MessageItemBody>
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  answers: { gap: theme.spacing(2) },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.dim,
  },
  check: { color: theme.colors.green },
  question: { color: theme.colors.cyan },
  error: { color: theme.colors.red },
}));
