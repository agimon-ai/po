import { useT } from '@agimon-ai/po-core/native';
import { Button, CloseIcon, EmptyState, MessageIcon, fontOf } from '@agimon-ai/po-native-components';
import type { ComponentRef } from 'react';
import { useMemo, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useCardState } from '../_lib/feedbackPresentation';
import { QuestionnaireView } from '../tool/_components/QuestionnairePrompt.native';
import { draftAnswers, emptyDraft, nextUnanswered, readPromptQuestions } from '../tool/_lib/questionnaireDraft';
import type { FeedbackQueueItem, FeedbackQueueProps } from './FeedbackQueue.types';

export function FeedbackCard({
  headingRef,
  item,
  onAnswer,
  onDecline,
  onDismiss,
  startCollapsed = false,
  now: fixedNow,
  startBusy = false,
  startError,
  startDraft,
}: Omit<FeedbackQueueProps, 'items'> & {
  item: FeedbackQueueItem;
  headingRef?: (node: ComponentRef<typeof Text> | null) => void;
}) {
  const t = useT();
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (item.inline || fixedNow !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [fixedNow, item.inline]);
  const now = fixedNow ?? clock;
  const questions = useMemo(() => readPromptQuestions({ questions: item.card.questions }), [item.card.questions]);
  const [localDraft, setLocalDraft] = useState(() => startDraft ?? emptyDraft(questions.length));
  const [localCurrent, setLocalCurrent] = useState(startDraft ? startDraft.length - 1 : 0);
  const draft = item.control?.draft.answers ?? localDraft;
  const current = item.control?.draft.step ?? localCurrent;
  const setDraft = (answers: typeof draft) =>
    item.control ? item.control.edit((previous) => ({ ...previous, answers })) : setLocalDraft(answers);
  const setCurrent = (step: number) =>
    item.control ? item.control.edit((previous) => ({ ...previous, step })) : setLocalCurrent(step);
  const [preview, setPreview] = useState(0);
  const [collapsed, setCollapsed] = useState(startCollapsed);
  const { busy, error, send, onReturn, question, summary } = useCardState(item, startBusy, startError);
  const changed = item.control?.hasOtherVersions
    ? t('userFeedback.ui.revised', 'This question changed. Review it and answer again.')
    : undefined;
  const draftLabel = summary ? t('userFeedback.ui.draft', 'Draft: {answer}', { answer: summary }) : undefined;
  if (onReturn)
    return (
      <View style={styles.card}>
        <Text style={styles.rose}>{t('userFeedback.cards.source', 'Agent · Question for you')}</Text>
        <Text style={styles.title}>{question}</Text>
        {draftLabel ? <Text style={styles.meta}>{draftLabel}</Text> : null}
        <Button size="card" variant="primary" onPress={() => void onReturn()}>
          {t('userFeedback.ui.returnToQuestion', 'Return to question')}
        </Button>
      </View>
    );
  return (
    <View style={styles.card} testID={`feedback-${item.card.id}`} accessibilityState={{ busy }}>
      {!item.inline ? (
        <>
          <View style={styles.header}>
            <Text style={[styles.rose, styles.headerLabel]}>
              {t('userFeedback.cards.source', 'Agent · Question for you')}
            </Text>
            {item.card.lasting ? null : (
              <Button
                variant="ghost"
                size="icon"
                accessibilityLabel={t('userFeedback.cards.dismiss', 'Dismiss question')}
                disabled={busy}
                onPress={() =>
                  void send(
                    () => onDismiss(item),
                    t(
                      'userFeedback.cards.dismissRefused',
                      'Could not dismiss this question. Your draft is kept; try again.',
                    ),
                  )
                }
              >
                <CloseIcon color="dim" />
              </Button>
            )}
          </View>

          {item.origin ? <Text style={styles.meta}>{item.origin}</Text> : null}
          {item.onOpenSession ? (
            <Button variant="ghost" size="card" onPress={item.onOpenSession}>
              {t('userFeedback.cards.openSession', 'Open session')}
            </Button>
          ) : null}
          <Text style={styles.rose}>
            {item.card.lasting
              ? t('userFeedback.cards.lasting', 'Stays open until someone decides')
              : t('userFeedback.cards.deadline', 'Available for {minutes} more min', {
                  minutes: Math.max(0, Math.ceil((item.card.expiresAt - now) / 60000)),
                })}
          </Text>
        </>
      ) : null}
      {changed ? (
        <Text accessibilityRole="alert" style={styles.meta}>
          {changed}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.meta}>
          {error}
        </Text>
      ) : null}
      <View pointerEvents={busy ? 'none' : 'auto'} accessibilityElementsHidden={false}>
        <QuestionnaireView
          inline={item.inline}
          headingRef={headingRef}
          durable={!!item.control}
          questions={questions}
          draft={draft}
          current={current}
          previewIndex={preview}
          collapsed={collapsed}
          busy={busy}
          onDraft={(next, settles) => {
            setDraft(next);
            if (settles) {
              const index = nextUnanswered(next, current);
              if (index >= 0) {
                setCurrent(index);
                setPreview(0);
              }
            }
          }}
          onCurrent={(index) => {
            setCurrent(index);
            setPreview(0);
          }}
          onPreview={setPreview}
          onCollapsed={setCollapsed}
          onSubmit={() =>
            void send(
              () => onAnswer(item, draftAnswers(questions, draft)),
              t('userFeedback.cards.refused', 'This answer could not be saved. Your draft is kept; try again.'),
            )
          }
          onCancel={() =>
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
        />
      </View>
    </View>
  );
}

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
        size="compact"
        surface="plain"
        icon={<MessageIcon />}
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
    <View style={styles.queue}>
      {snapshotError ? (
        <EmptyState
          size="inline"
          title={t('userFeedback.cards.stale', 'Questions could not refresh. Showing the last loaded questions.')}
          action={onRetry ? { label: t('common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : null}
      {items.length > 1 ? (
        <View style={styles.nav}>
          <Button variant="ghost" size="card" disabled={index === 0} onPress={() => setPosition(index - 1)}>
            {t('userFeedback.cards.previous', 'Previous')}
          </Button>
          <Text style={styles.meta}>
            {t('userFeedback.cards.position', '{index} of {count}', { index: index + 1, count: items.length })}
          </Text>
          <Button
            variant="ghost"
            size="card"
            disabled={index === items.length - 1}
            onPress={() => setPosition(index + 1)}
          >
            {t('userFeedback.cards.next', 'Next')}
          </Button>
        </View>
      ) : null}
      {items.map((item, at) => (
        <View key={item.key} style={at === index ? styles.visible : styles.hidden}>
          <FeedbackCard item={item} {...props} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  queue: { gap: theme.spacing(2) },
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  // The host's group card is the frame; a second border and inset here only cost width.
  card: { gap: theme.spacing(3) },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2) },
  headerLabel: { flex: 1 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  rose: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.magenta },
  visible: { display: 'flex' },
  hidden: { display: 'none' },
}));
