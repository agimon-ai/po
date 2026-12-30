import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';

import { FeedbackCard } from '../../_components/FeedbackQueue';
import { matchesFeedbackAnchor } from '../../_lib/feedbackActivityModel';
import { presentation, useFeedbackActivity } from '../../_lib/feedbackActivityStore';
import { askCallSummary, askResultView } from '../_lib/askUserText';

/** The answered list, or the outcome that stood in for it. */
function AskUserQuestionBody({ result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  if (running) {
    return (
      <MessageItemBody data-testid="tool-result-ask_user_question">
        <MessageItemStatus tone="running">{t('userFeedback.ui.running', 'running')}</MessageItemStatus>
      </MessageItemBody>
    );
  }
  const view = askResultView(result?.details, output);
  if (view.kind === 'cancelled') {
    return (
      <MessageItemBody data-testid="tool-result-ask_user_question">
        <MessageItemStatus tone="running">{t('userFeedback.ui.cancelled', 'cancelled')}</MessageItemStatus>
      </MessageItemBody>
    );
  }
  if (view.kind === 'voice') {
    return (
      <MessageItemBody data-testid="tool-result-ask_user_question">
        <pre className="whitespace-pre-wrap break-words text-po-dim">{view.prompt}</pre>
      </MessageItemBody>
    );
  }
  if (view.kind === 'text') {
    return (
      <MessageItemBody data-testid="tool-result-ask_user_question">
        {view.text ? (
          <pre className={`whitespace-pre-wrap break-words ${isError ? 'text-po-red' : 'text-po-dim'}`}>
            {view.text}
          </pre>
        ) : (
          <MessageItemStatus tone={isError ? 'error' : 'ok'}>
            {isError ? t('userFeedback.ui.failed', 'failed') : t('userFeedback.ui.submitted', 'submitted')}
          </MessageItemStatus>
        )}
      </MessageItemBody>
    );
  }
  return (
    <MessageItemBody data-testid="tool-result-ask_user_question">
      {view.answers.length === 0 ? (
        <MessageItemStatus tone="ok">{t('userFeedback.ui.submitted', 'submitted')}</MessageItemStatus>
      ) : (
        <ul className="flex flex-col gap-1">
          {view.answers.map((answer, index) => (
            <li key={`${String(index)}-${answer.question}`} className="break-words">
              <span className="text-po-green">✓</span> <span className="text-po-cyan">{answer.question}</span>:{' '}
              <span className="text-po-dim">{answer.answer}</span>
            </li>
          ))}
        </ul>
      )}
    </MessageItemBody>
  );
}

/**
 * The ask_user_question tool's timeline item: "N question(s) (headers)" in
 * the header, the web half of the TUI renderCall, and the answered list or
 * the outcome that stood in for it in the body. Only verified, pending
 * durable receipts replace this record with an interactive questionnaire.
 */
export function AskUserQuestionToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const sessionId = props.sessionId ?? '';
  const inspect = props.toolInteraction === 'inspect';
  const activity = useFeedbackActivity(inspect ? null : props.sessionId);
  const card = inspect
    ? undefined
    : activity.cards.find((candidate) => matchesFeedbackAnchor(sessionId, candidate, props));
  const summary = askCallSummary(props.args, t);
  const header = (
    <MessageItemHeader title={props.toolName}>
      <span data-testid="tool-call-ask_user_question" className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0 whitespace-nowrap text-po-hi">{summary.count}</span>
        {summary.headers ? <span className="min-w-0 truncate text-po-dim">({summary.headers})</span> : null}
      </span>
    </MessageItemHeader>
  );
  // A waiting or sent question is a calm ask, not an outcome: the same accent GentleAsk uses.
  if (card) {
    const item = { ...presentation.item(sessionId, card), inline: true };
    return (
      <MessageItem tone="accent">
        {header}
        <MessageItemBody>
          <section
            tabIndex={-1}
            data-feedback-id={card.id}
            aria-label={card.questions[0]?.question}
            className="rounded-lg focus:ring-2 focus:ring-po-magenta"
          >
            <FeedbackCard key={item.key} item={item} {...presentation.actions} />
          </section>
        </MessageItemBody>
      </MessageItem>
    );
  }
  const details = props.result?.details;
  if (details && typeof details === 'object' && 'id' in details && typeof details.id === 'string')
    return (
      <MessageItem tone="accent">
        {header}
        <MessageItemBody data-testid="tool-result-ask_user_question">
          <MessageItemStatus tone="accent">
            {props.toolInteraction === 'inspect'
              ? t('userFeedback.ui.questionRecord', 'Question sent (read-only)')
              : t('userFeedback.ui.questionSent', 'Question sent')}
          </MessageItemStatus>
        </MessageItemBody>
      </MessageItem>
    );
  return (
    <MessageItem tone={toolTone({ running: props.running, isError: props.isError })}>
      {header}
      <AskUserQuestionBody {...props} />
    </MessageItem>
  );
}
