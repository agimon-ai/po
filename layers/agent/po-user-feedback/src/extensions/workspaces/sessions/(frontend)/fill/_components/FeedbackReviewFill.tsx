import { useT } from '@agimon-ai/po-core/web';
import { Button, LoadingState } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { HomeFeedback } from '../../_components/HomeFeedback';
import { presentation, refreshFeedback, useFeedbackActivity } from '../../_lib/feedbackActivityStore';

export interface ReviewProps {
  requestIntent?: { sessionId: string; requestId: string; revision: number; workspaceId?: string };
  onRequestConsumed?: () => void;
  resolveHomeRequest?: (
    sessionId: string,
    requestId: string,
    pending?: readonly string[],
    workspaceId?: string,
  ) => 'pending' | 'resolved-elsewhere' | 'unavailable';
}

export function FeedbackReviewFill({
  target,
  resolve,
}: {
  target: NonNullable<ReviewProps['requestIntent']>;
  resolve: ReviewProps['resolveHomeRequest'];
}) {
  const t = useT();
  const { sessionId, requestId, revision, workspaceId } = target;
  const { cards, snapshotError } = useFeedbackActivity(sessionId);
  const [attempt, setAttempt] = useState(0);
  const [check, setCheck] = useState<{ attempt: number; read: boolean }>();
  useEffect(() => {
    let current = true;
    void refreshFeedback(sessionId).then(
      () => current && setCheck({ attempt, read: true }),
      () => current && setCheck({ attempt, read: false }),
    );
    return () => {
      current = false;
    };
  }, [sessionId, attempt]);
  if (check?.attempt !== attempt)
    return <LoadingState label={t('userFeedback.cards.checking', 'Checking this question…')} />;
  const status = resolve?.(
    sessionId,
    requestId,
    cards.map(({ id }) => id),
    workspaceId,
  );
  const card = cards.find(({ id }) => id === requestId);
  if (check.read && !snapshotError && status === 'pending' && card?.revision === revision)
    return <HomeFeedback items={[presentation.item(sessionId, card)]} {...presentation.actions} />;
  return (
    <div role="alert">
      {!check.read || snapshotError || !status || status === 'unavailable'
        ? t('userFeedback.cards.loadFailure', 'Po could not load questions.')
        : card
          ? t('userFeedback.cards.changedReopen', 'This question changed. Go back and open the latest version.')
          : t('userFeedback.cards.alreadyHandled', 'Already handled')}
      <Button className="min-h-11" onClick={() => setAttempt(attempt + 1)}>
        {t('common.tryAgain', 'Try again')}
      </Button>
    </div>
  );
}
