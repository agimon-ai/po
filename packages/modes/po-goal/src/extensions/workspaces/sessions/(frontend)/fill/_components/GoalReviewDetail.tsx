import { useT } from '@agimon-ai/po-core/web';
import { Badge } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { goalCriterionState } from '../../../../../../types/goalView';
import type { ReviewDetailProps } from '../../../../../../types/reviewDetail';
import { criterionStateLabel, criterionStateTone } from '../_lib/goalCommands';
import { goalCriteria } from '../_lib/goalCriteriaStore';

/** Criteria met and unmet in the current goal's last review, shown inside the Review tab. */
export function GoalReviewDetail({ sessionId }: ReviewDetailProps) {
  const t = useT();
  const view = useStore(goalCriteria.store, (state) => goalCriteria.select(state, sessionId).view);
  if (!view || !view.lastReview || view.criteria.length === 0) return null;
  const score = view.lastReview.score;

  return (
    <div data-testid="review-detail-goal" className="flex flex-col gap-1.5 pt-1">
      <div className="flex items-center gap-2 text-xs text-po-dim">
        <span>{t('goal.ui.lastReviewCriteria', 'Last review criteria')}</span>
        {score === undefined ? null : (
          <span className="tabular-nums">{t('goal.ui.lastScore', 'Last score {score}/10', { score })}</span>
        )}
      </div>
      <ol data-testid="review-detail-goal-criteria" className="flex flex-col gap-1">
        {view.criteria.map(({ id, text }) => {
          const state = goalCriterionState(view, id);
          return (
            <li
              key={id}
              data-testid={`review-detail-goal-criterion-${id}`}
              className="flex min-w-0 items-start gap-2 text-xs"
            >
              <span className="w-6 shrink-0 font-mono text-po-dim">{id}</span>
              <span
                className={
                  state === 'unmet' ? 'min-w-0 flex-1 break-words text-po-hi' : 'min-w-0 flex-1 break-words text-po-dim'
                }
              >
                {text}
              </span>
              <Badge tone={criterionStateTone(state)} size="xs" className="shrink-0">
                {criterionStateLabel(t, state)}
              </Badge>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
