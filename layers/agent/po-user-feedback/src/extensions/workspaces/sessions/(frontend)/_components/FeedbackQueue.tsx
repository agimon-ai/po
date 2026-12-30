import { useT } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, CloseIcon, EmptyState } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { QuestionAnswer } from '../../../../../types/questionnaire';
import { useCardState } from '../_lib/feedbackPresentation';
import { QuestionnaireForm } from '../tool/_components/QuestionnairePrompt';
import type { FeedbackQueueItem, FeedbackQueueProps } from './FeedbackQueue.types';

export function FeedbackCard({
  item,
  onAnswer,
  onDecline,
  onDismiss,
  startCollapsed,
  now: fixedNow,
  startBusy = false,
  startError,
  startDraft,
}: Omit<FeedbackQueueProps, 'items'> & { item: FeedbackQueueItem }) {
  const t = useT();
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (item.inline || fixedNow !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [fixedNow, item.inline]);
  const now = fixedNow ?? clock;
  const { busy, error, send, onReturn, question, summary } = useCardState(item, startBusy, startError);
  const changed = item.control?.hasOtherVersions
    ? t('userFeedback.ui.revised', 'This question changed. Review it and answer again.')
    : undefined;
  const draftLabel = summary ? t('userFeedback.ui.draft', 'Draft: {answer}', { answer: summary }) : undefined;
  if (onReturn)
    return (
      <section className="flex min-w-0 flex-col gap-2 py-4">
        <p className="text-sm text-po-magenta">{t('userFeedback.cards.source', 'Agent · Question for you')}</p>
        <strong className="wrap-anywhere">{question}</strong>
        {draftLabel ? <span className="text-sm text-po-dim wrap-anywhere">{draftLabel}</span> : null}
        <Button className="min-h-11" onClick={() => void onReturn()}>
          {t('userFeedback.ui.returnToQuestion', 'Return to question')}
        </Button>
      </section>
    );
  return (
    <section aria-busy={busy} data-testid={`feedback-${item.card.id}`} className="flex min-w-0 flex-col gap-3">
      {!item.inline ? (
        <header className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-sm font-medium text-po-magenta">
              {t('userFeedback.cards.source', 'Agent · Question for you')}
            </p>
            {item.card.lasting ? null : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="-my-3 -mr-3 size-11 shrink-0 text-po-dim"
                aria-label={t('userFeedback.cards.dismiss', 'Dismiss question')}
                disabled={busy}
                onClick={() =>
                  void send(
                    () => onDismiss(item),
                    t(
                      'userFeedback.cards.dismissRefused',
                      'Could not dismiss this question. Your draft is kept; try again.',
                    ),
                  )
                }
              >
                <CloseIcon aria-hidden className="size-3.5" />
              </Button>
            )}
          </div>
          <p className="min-w-0 text-sm break-words text-po-dim">
            {item.origin ? `${item.origin} · ` : null}
            {item.card.lasting
              ? t('userFeedback.cards.lasting', 'Stays open until someone decides')
              : t('userFeedback.cards.deadline', 'Available for {minutes} more min', {
                  minutes: Math.max(0, Math.ceil((item.card.expiresAt - now) / 60000)),
                })}
          </p>
        </header>
      ) : null}
      {changed ? <output className="text-sm text-po-dim">{changed}</output> : null}
      {error ? (
        <p role="alert" className="text-sm text-po-dim">
          {error}
        </p>
      ) : null}
      <fieldset disabled={busy} className="min-w-0">
        <QuestionnaireForm
          inline={item.inline}
          control={item.control}
          initialDraft={startDraft}
          initialCollapsed={startCollapsed}
          initialCurrent={startDraft ? startDraft.length - 1 : 0}
          args={{ questions: item.card.questions }}
          requestId={item.key}
          sessionId={item.sessionId}
          busy={busy}
          onSubmit={(answers: QuestionAnswer[]) =>
            void send(
              () => onAnswer(item, answers),
              t('userFeedback.cards.refused', 'This answer could not be saved. Your draft is kept; try again.'),
            )
          }
          onDismiss={() =>
            void send(
              () => onDecline(item),
              t('userFeedback.cards.refused', 'This answer could not be saved. Your draft is kept; try again.'),
            )
          }
          dismissLabel={t('userFeedback.cards.decline', 'Decline')}
          submitLabel={
            busy
              ? t('userFeedback.cards.submitting', 'Submitting…')
              : item.control
                ? t('userFeedback.ui.sendAnswer', 'Send answer')
                : t('userFeedback.cards.submit', 'Submit')
          }
          footerStart={
            item.onOpenSession ? (
              <Button variant="ghost" size="md" className="-ml-2 min-h-11 text-po-green" onClick={item.onOpenSession}>
                {t('userFeedback.cards.openSession', 'Open session')}
                <ArrowRightIcon aria-hidden className="size-4" />
              </Button>
            ) : undefined
          }
        />
      </fieldset>
    </section>
  );
}

/** Mounted cards retain drafts across queue navigation; removing a card drops its draft. */
export function FeedbackQueue({ items, focusCardId, snapshotError, onRetry, ...props }: FeedbackQueueProps) {
  const t = useT();
  const [nav, setNav] = useState<{ forFocus?: string; position: number }>({ position: 0 });
  const focusedIndex = focusCardId ? items.findIndex((item) => item.card.id === focusCardId) : -1;
  const position =
    focusCardId !== undefined && nav.forFocus !== focusCardId && focusedIndex >= 0 ? focusedIndex : nav.position;
  const setPosition = (next: number) => setNav({ forFocus: focusCardId, position: next });
  const index = Math.min(position, Math.max(0, items.length - 1));
  const missingFocused = focusCardId !== undefined && !items.some((item) => item.card.id === focusCardId);
  if (items.length === 0)
    return (
      <EmptyState
        size="inline"
        tone={snapshotError ? 'error' : 'neutral'}
        title={
          snapshotError
            ? t('userFeedback.cards.loadFailure', 'Po could not load questions.')
            : missingFocused
              ? t('userFeedback.cards.alreadyHandled', 'Already handled')
              : t('userFeedback.cards.empty', 'No questions waiting')
        }
        description={
          snapshotError ? undefined : t('userFeedback.cards.emptyHelp', 'Questions from your agent will appear here.')
        }
        action={snapshotError && onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
      />
    );
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={t('userFeedback.cards.title', 'Questions')}>
      {snapshotError ? (
        <EmptyState
          size="inline"
          tone="error"
          title={t('userFeedback.cards.stale', 'Questions could not refresh. Showing the last loaded questions.')}
          action={onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : null}
      {items.length > 1 ? (
        <nav className="flex items-center justify-between gap-2">
          <Button variant="ghost" size="sm" disabled={index === 0} onClick={() => setPosition(index - 1)}>
            {t('userFeedback.cards.previous', 'Previous')}
          </Button>
          <span className="text-sm text-po-dim" aria-live="polite">
            {t('userFeedback.cards.position', '{index} of {count}', { index: index + 1, count: items.length })}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={index === items.length - 1}
            onClick={() => setPosition(index + 1)}
          >
            {t('userFeedback.cards.next', 'Next')}
          </Button>
        </nav>
      ) : null}
      {items.map((item, at) => (
        <div key={item.key} hidden={at !== index}>
          <FeedbackCard item={item} {...props} />
        </div>
      ))}
    </section>
  );
}
