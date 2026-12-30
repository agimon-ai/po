import { useT, type TransientTab, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  EmptyState,
  EditIcon,
  TrashIcon,
  SparklesIcon,
  Textarea,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { MAX_GOAL_CRITERIA, MAX_CRITERION_LENGTH, MAX_OBJECTIVE_LENGTH } from '../../../../../../types/goal';
import { goalCriterionState } from '../../../../../../types/goalView';
import {
  budgetHintOf,
  CLEAR_GOAL_COMMAND,
  criterionStateLabel,
  criterionStateTone,
  goalObjectiveCommand,
  goalChecklistCommand,
  goalStateParts,
  goalStatusLabel,
  goalStatusTone,
  lifecycleCommandOf,
  PAUSE_GOAL_COMMAND,
} from '../_lib/goalCommands';
import { recordGoalCriteria } from '../_lib/goalCriteriaStore';
import { RemoveGoalDialog } from './RemoveGoalDialog';
import { useGoalActivityAction } from './useGoalActivityAction';

export function goalTab(): TransientTab {
  return { id: 'goal-document', label: 'Goal', translateLabel: (t) => t('goal.ui.goal', 'Goal'), panel: GoalPanel };
}
export function GoalPanel(props: WebPluginSlotProps) {
  return <SessionGoal key={props.sessionId} {...props} />;
}

type Draft = {
  kind: 'objective' | 'criterion' | 'remove' | 'clear' | 'goal';
  index: number;
  text: string;
  baseline: string;
};
function SessionGoal(props: WebPluginSlotProps) {
  const t = useT();
  const [draft, setDraft] = useState<Draft>();
  const { view, criteriaView, rawCriteria, send, pending, error, clearError } = useGoalActivityAction(props, () => {
    if (draft?.kind === 'goal') props.closeTransientTab('goal-document');
    setDraft(undefined);
  });
  useEffect(() => {
    if (props.sessionId !== null) recordGoalCriteria(props.sessionId, rawCriteria);
  }, [props.sessionId, rawCriteria]);
  if (!view) return <EmptyState title={t('goal.ui.goalStatusUnavailable', 'Goal status unavailable')} />;
  const { status } = goalStateParts(view.state);
  const lifecycle = lifecycleCommandOf(status);
  const writable = props.canInteract !== false && props.sessionId !== null;
  const rows = criteriaView?.criteria.map((c) => c.text) ?? [];
  const baseline = JSON.stringify([view.objective, rows]);
  const busy = pending || !!draft;
  const stale = draft && draft.baseline !== baseline;
  const start = (kind: Draft['kind'], index = -1) => {
    clearError();
    setDraft({ kind, index, baseline, text: kind === 'objective' ? view.objective : (rows[index] ?? '') });
  };
  const cancel = () => {
    clearError();
    setDraft(undefined);
  };
  const notice = pending
    ? t('goal.ui.waitingForGoalUpdate', 'Waiting for the goal to update…')
    : error
      ? t(
          'goal.ui.goalChangeNotConfirmed',
          'The goal change could not be confirmed. Check the goal before trying again.',
        )
      : undefined;
  const objective = t('goal.ui.objective', 'Objective');
  const remove = t('goal.ui.remove', 'Remove');
  const edit = t('goal.ui.edit', 'Edit');
  const removeGoal = t('goal.ui.removeGoal', 'Remove goal');
  const cancelButton = (
    <Button size="sm" variant="outline" disabled={pending} onClick={cancel}>
      {t('goal.ui.cancel', 'Cancel')}
    </Button>
  );
  function editor(item: Draft) {
    const isObjective = item.kind === 'objective';
    const next = rows.slice();
    if (!isObjective) next[item.index] = item.text;
    const command = isObjective ? goalObjectiveCommand(item.text) : goalChecklistCommand(next);
    const unchanged = item.text.trim() === (isObjective ? view?.objective : rows[item.index]);
    return (
      <div className="min-w-0 flex-1 space-y-2">
        <Textarea
          autoFocus
          aria-label={isObjective ? objective : t('goal.ui.criterion', 'Criterion')}
          rows={isObjective ? 6 : 2}
          maxLength={isObjective ? MAX_OBJECTIVE_LENGTH : MAX_CRITERION_LENGTH}
          value={item.text}
          disabled={pending}
          onChange={(e) => setDraft({ ...item, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !pending) cancel();
          }}
        />
        {!command && !isObjective && (
          <p className="text-sm text-po-dim">
            {t('goal.ui.uniqueCriterion', 'Enter one unique criterion on a single line.')}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {cancelButton}
          <Button size="sm" disabled={!command || unchanged || pending} onClick={() => command && send(command)}>
            {t('goal.ui.save', 'Save')}
          </Button>
        </div>
      </div>
    );
  }
  function confirmRemoval(index?: number) {
    const command = goalChecklistCommand(index === undefined ? [] : rows.filter((_, i) => i !== index));
    return (
      <div className="flex flex-wrap items-center justify-end gap-2 py-2">
        <span>
          {index === undefined
            ? t('goal.ui.clearCriteria', 'Remove all criteria?')
            : t('goal.ui.removeCriterion', 'Remove this criterion?')}
        </span>
        {cancelButton}
        <Button variant="danger" size="sm" disabled={!command || pending} onClick={() => command && send(command)}>
          {remove}
        </Button>
      </div>
    );
  }
  const active = writable && !stale ? draft : undefined;
  return (
    <div data-testid="goal-panel" className="flex min-h-0 min-w-0 flex-1 flex-col text-po-text">
      <header className="flex flex-wrap items-center gap-3 border-b border-po-border px-4 py-2">
        <SparklesIcon className="size-5" />
        <strong>{t('goal.ui.goal', 'Goal')}</strong>
        <Badge tone={goalStatusTone(status)}>{goalStatusLabel(t, status)}</Badge>
        {writable && (
          <>
            <Button
              className="ml-auto text-po-red"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => start('goal')}
            >
              <TrashIcon className="size-4" />
              {removeGoal}
            </Button>
            {lifecycle && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busy}
                    aria-label={t('goal.ui.goalActions', 'Goal actions')}
                  >
                    <KebabIcon className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem onSelect={() => send(lifecycle)}>
                    {lifecycle === PAUSE_GOAL_COMMAND ? t('goal.ui.pause', 'Pause') : t('goal.ui.resume', 'Resume')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        )}
      </header>
      {notice && (
        <p role="status" className="px-4 py-2 text-sm">
          {notice}
        </p>
      )}
      {stale && !pending && (
        <div role="alert" className="flex items-center justify-between p-3">
          {t('goal.ui.stale', 'The goal changed. Cancel this edit and review the latest goal.')}
          {cancelButton}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-2 sm:p-5">
        <article className="mx-auto max-w-4xl rounded-lg border border-po-border bg-po-panel p-4 sm:px-8 sm:py-6">
          <div className="mb-3 flex items-center justify-between">
            <h1 className="text-2xl font-bold text-po-hi">{objective}</h1>
            {writable && active?.kind !== 'objective' && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => start('objective')}>
                <EditIcon className="size-4" />
                {edit}
              </Button>
            )}
          </div>
          {active?.kind === 'objective' ? (
            editor(active)
          ) : (
            <p className="whitespace-pre-wrap wrap-anywhere text-base leading-relaxed">{view.objective}</p>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-po-border pt-5">
            <h2 className="text-xl font-semibold text-po-hi">{t('goal.ui.definitionOfDone', 'Definition of Done')}</h2>
            <span className="text-sm text-po-dim">
              {rows.length === 1
                ? t('goal.ui.singleCriterion', '1 criterion')
                : t('goal.ui.criteriaTotal', '{count} criteria', { count: rows.length })}
            </span>
            {writable && rows.length > 0 && (
              <Button variant="ghost" size="sm" className="ml-auto" disabled={busy} onClick={() => start('clear')}>
                {t('goal.ui.removeAll', 'Remove all')}
              </Button>
            )}
          </div>
          {active?.kind === 'clear' && confirmRemoval()}
          <ol className="divide-y divide-po-border">
            {criteriaView?.criteria.map(({ id, text }, i) => {
              const state = goalCriterionState(criteriaView, id);
              return (
                <li className="flex items-start gap-3 py-4" key={id}>
                  <span className="font-mono font-semibold text-po-green">{id}</span>
                  {active?.kind === 'criterion' && active.index === i ? (
                    editor(active)
                  ) : (
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="min-w-0 flex-1 basis-56 wrap-anywhere">{text}</p>
                        <Badge size="xs" tone={criterionStateTone(state)}>
                          {criterionStateLabel(t, state)}
                        </Badge>
                        {writable && (
                          <>
                            <Button
                              size="icon"
                              variant="ghost"
                              aria-label={edit + ' ' + id}
                              disabled={busy}
                              onClick={() => start('criterion', i)}
                            >
                              <EditIcon className="size-4" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="text-po-red"
                              aria-label={remove + ' ' + id}
                              disabled={busy}
                              onClick={() => start('remove', i)}
                            >
                              <TrashIcon className="size-4" />
                            </Button>
                          </>
                        )}
                      </div>
                      {active?.kind === 'remove' && active.index === i && confirmRemoval(i)}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          {writable &&
            rows.length < MAX_GOAL_CRITERIA &&
            (active?.kind === 'criterion' && active.index === rows.length ? (
              editor(active)
            ) : (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => start('criterion', rows.length)}>
                {t('goal.ui.addCriterion', 'Add criterion')}
              </Button>
            ))}
        </article>
      </div>
      <footer className="flex flex-wrap justify-between gap-2 border-t border-po-border px-4 py-2 text-sm text-po-dim">
        <span>
          {t('goal.ui.tokenBudget', 'Token budget')}: {budgetHintOf(view.state) || t('goal.ui.none', 'None')}
        </span>
        {writable && t('goal.ui.nextTurn', 'Changes take effect next turn')}
      </footer>
      <RemoveGoalDialog
        objective={view.objective}
        open={active?.kind === 'goal'}
        pending={pending}
        notice={notice}
        onConfirm={() => send(CLEAR_GOAL_COMMAND)}
        onCancel={cancel}
      />
    </div>
  );
}
