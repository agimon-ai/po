import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { EmptyState, LoadingState } from '@agimon-ai/po-native-components';
import { useEffect, useState } from 'react';

import { FeedbackQueue } from '../../_components/FeedbackQueue.native';
import { presentation, refreshFeedback, useFeedbackActivity } from '../../_lib/feedbackActivityStore.native';
import { FeedbackActivityFill } from './FeedbackActivityFill.native';

type Target = NonNullable<WebPluginSlotProps['reviewTarget']>;

/** The Feedback group, or the one question a direct review opened. */
export function FeedbackActivityEntry(props: WebPluginSlotProps) {
  const { sessionId, reviewTarget } = props;
  return sessionId !== null && reviewTarget?.kind === 'feedback' ? (
    <FeedbackReview sessionId={sessionId} target={reviewTarget} />
  ) : (
    <FeedbackActivityFill {...props} />
  );
}

/** Reads the host's saved questions, so it needs no transcript card and never wakes the session. */
function FeedbackReview({ sessionId, target }: { sessionId: string; target: Target }) {
  const t = useT();
  const { cards, snapshotError } = useFeedbackActivity(sessionId);
  const key = JSON.stringify([sessionId, target.id, target.revision]);
  const [attempt, setAttempt] = useState(0);
  const [check, setCheck] = useState<{ key: string; attempt: number; read: boolean }>();
  useEffect(() => {
    let current = true;
    void refreshFeedback(sessionId)
      .catch(() => false)
      .then((read) => {
        if (current) setCheck({ key, attempt, read });
      });
    return () => {
      current = false;
    };
  }, [sessionId, key, attempt]);
  if (check?.key !== key || check.attempt !== attempt)
    return <LoadingState size="compact" label={t('userFeedback.cards.checking', 'Checking this question…')} />;
  const retry = { label: t('common.tryAgain', 'Try again'), onAction: () => setAttempt((count) => count + 1) };
  if (!check.read || snapshotError)
    return (
      <EmptyState
        size="compact"
        tone="error"
        title={t('userFeedback.cards.loadFailure', 'Po could not load questions.')}
        action={retry}
      />
    );
  const card = cards.find(({ id }) => id === target.id);
  if (!card) return <EmptyState size="compact" title={t('userFeedback.cards.alreadyHandled', 'Already handled')} />;
  if (card.revision !== target.revision)
    return (
      <EmptyState
        size="compact"
        title={t('userFeedback.cards.changedReopen', 'This question changed. Go back and open the latest version.')}
        action={retry}
      />
    );
  return <FeedbackQueue items={[presentation.item(sessionId, card)]} {...presentation.actions} />;
}
