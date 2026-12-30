import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type ChangeEvent, type KeyboardEvent, useState } from 'react';

import { MAX_GOAL_CRITERIA, MAX_OBJECTIVE_LENGTH } from '../../../../../../types/goal';
import { criteriaLineCount, editGoalCommand, formatCriteriaLines } from '../_lib/goalCommands';

/**
 * Correcting the objective the agent is working to.
 *
 * The form is the command it sends, so it shows that command rather than
 * describing it: `/goal edit` is what a reader would have typed in the
 * terminal, and seeing it spelled out is what makes the collapsed whitespace
 * and the omitted budget flag legible instead of surprising.
 *
 * The budget field starts empty on purpose. `/goal edit` leaves the budget
 * alone unless `--tokens` is present, so blank means keep, and the budget the
 * goal holds sits in the placeholder where it reads as the default rather than
 * as something already typed.
 *
 * The Definition of Done opens on the criteria the goal holds, one per line.
 * Emptying it clears them; the counter is what the session will keep.
 */
export function EditGoalDialog({
  objective,
  budgetHint,
  criteria,
  open,
  onSubmit,
  onCancel,
  pending,
  notice,
}: {
  objective: string;
  /** The budget the goal holds, worded as the session words it; empty when it has none. */
  budgetHint: string;
  /** The Definition of Done the goal holds now; absent or empty when it has none. */
  criteria?: readonly { text: string }[];
  open: boolean;
  onSubmit: (command: string) => void;
  onCancel: () => void;
  pending?: boolean;
  notice?: string;
}) {
  const t = useT();
  const [draft, setDraft] = useState(objective);
  const [budget, setBudget] = useState('');
  const initialDone = formatCriteriaLines(criteria);
  const [done, setDone] = useState(initialDone);
  const command = editGoalCommand(draft, budget, done, (criteria?.length ?? 0) > 0);
  const overLimit = draft.trim().length > MAX_OBJECTIVE_LENGTH;
  const doneCount = criteriaLineCount(done);
  const doneOverLimit = doneCount > MAX_GOAL_CRITERIA;

  const save = (): void => {
    if (pending || command === undefined) return;
    onSubmit(command);
  };

  /** Cmd/Ctrl+Enter saves from either field, the way a composer sends. */
  const saveOnModEnter = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    save();
  };

  const close = (): void => {
    setDraft(objective);
    setBudget('');
    setDone(initialDone);
    onCancel();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next: boolean) => {
        if (!next && !pending) close();
      }}
    >
      <DialogContent width="lg" data-testid="goal-edit-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('goal.ui.editGoal', 'Edit goal')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t(
              'goal.ui.thisReplacesTheObjectiveTheAgentIsWorkingToItTakesEffectOnTheNextTurn',
              'This replaces the objective the agent is working to. It takes effect on the next turn.',
            )}
          </DialogDescription>
          <div className="flex flex-col gap-1">
            <Label htmlFor="goal-edit-objective">{t('goal.ui.objective', 'Objective')}</Label>
            <Textarea
              id="goal-edit-objective"
              data-testid="goal-edit-objective"
              value={draft}
              readOnly={pending}
              rows={8}
              className="min-h-40 resize-y"
              spellCheck={false}
              aria-invalid={overLimit || undefined}
              onKeyDown={saveOnModEnter}
              onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value)}
            />
            <span
              data-testid="goal-edit-count"
              className={`self-end text-sm tabular-nums ${overLimit ? 'text-po-red' : 'text-po-dim'}`}
            >
              {draft.trim().length.toLocaleString()}/{MAX_OBJECTIVE_LENGTH.toLocaleString()}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="goal-edit-done">{t('goal.ui.definitionOfDone', 'Definition of Done')}</Label>
            <span id="goal-edit-done-hint" className="text-sm text-po-dim">
              {t(
                'goal.ui.definitionOfDoneHint',
                'One criterion per line. The reviewer checks each one before the goal can complete.',
              )}
            </span>
            <Textarea
              id="goal-edit-done"
              data-testid="goal-edit-done"
              value={done}
              readOnly={pending}
              rows={4}
              className="min-h-24 resize-y"
              spellCheck={false}
              aria-describedby="goal-edit-done-hint"
              aria-invalid={doneOverLimit || undefined}
              onKeyDown={saveOnModEnter}
              onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDone(event.target.value)}
            />
            <span
              data-testid="goal-edit-done-count"
              className={`self-end text-sm tabular-nums ${doneOverLimit ? 'text-po-red' : 'text-po-dim'}`}
            >
              {doneCount}/{MAX_GOAL_CRITERIA}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="goal-edit-budget">{t('goal.ui.tokenBudget', 'Token budget')}</Label>
            <Input
              id="goal-edit-budget"
              data-testid="goal-edit-budget"
              value={budget}
              readOnly={pending}
              placeholder={
                budgetHint === ''
                  ? t('goal.ui.noneLeaveBlankToKeepItThatWay', 'None. Leave blank to keep it that way.')
                  : t('goal.ui.keepBudget', '{budget}. Leave blank to keep it.', { budget: budgetHint })
              }
              onKeyDown={saveOnModEnter}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setBudget(event.target.value)}
            />
          </div>
          <p
            data-testid="goal-edit-preview"
            title={command}
            className="line-clamp-3 break-words font-mono text-sm text-po-dim"
          >
            {command ?? t('goal.ui.nothingToSend', 'Nothing to send')}
          </p>
          {notice ? (
            <p role="status" className="text-sm text-po-dim">
              {notice}
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" size="md" data-testid="goal-edit-cancel" onClick={close} disabled={pending}>
              {t('goal.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              data-testid="goal-edit-save"
              disabled={pending || command === undefined}
              onClick={save}
            >
              {t('goal.ui.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
