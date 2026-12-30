import { useT } from '@agimon-ai/po-core/web';
import { Badge } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { type GoalCriteriaStatusView, goalCriterionState } from '../../../../../../types/goalView';
import { criterionStateLabel, criterionStateTone, hasUnmetCriteria } from '../_lib/goalCommands';

/**
 * The goal's Definition of Done in the activity row: a count pill with the
 * last reviewer score, opening onto the numbered c1..cn checklist. It opens on
 * its own when the reviewer named a criterion unmet, so the reason a
 * completion was refused is visible without a click.
 */
export function GoalCriteriaChecklist({ view, defaultOpen }: { view: GoalCriteriaStatusView; defaultOpen?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen ?? hasUnmetCriteria(view));
  const score = view.lastReview?.score;
  return (
    <div data-testid="activity-goal-criteria" className="flex flex-col gap-1">
      <button
        type="button"
        data-testid="activity-goal-criteria-toggle"
        aria-expanded={open}
        className="flex min-w-0 items-center gap-2 self-start text-sm text-po-dim hover:text-po-hi"
        onClick={() => setOpen((value) => !value)}
      >
        <Badge tone="neutral" size="sm">
          {t('goal.ui.criteriaCount', '{count} done criteria', { count: view.criteria.length })}
        </Badge>
        {score === undefined ? null : (
          <span data-testid="activity-goal-criteria-score" className="tabular-nums">
            {t('goal.ui.lastScore', 'Last score {score}/10', { score })}
          </span>
        )}
      </button>
      {open ? (
        <ol data-testid="activity-goal-criteria-list" className="flex flex-col gap-1">
          {view.criteria.map(({ id, text }) => {
            const state = goalCriterionState(view, id);
            return (
              <li key={id} data-testid={`activity-goal-criterion-${id}`} className="flex min-w-0 items-start gap-2">
                <span className="w-6 shrink-0 font-mono text-sm text-po-dim">{id}</span>
                <span className="min-w-0 flex-1 break-words text-sm text-po-hi">{text}</span>
                <Badge tone={criterionStateTone(state)} size="xs" className="shrink-0">
                  {criterionStateLabel(t, state)}
                </Badge>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
