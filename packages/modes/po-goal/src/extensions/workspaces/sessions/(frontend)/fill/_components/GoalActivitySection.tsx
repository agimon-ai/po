import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  EmptyState,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  KebabIcon,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import {
  budgetHintOf,
  CLEAR_GOAL_COMMAND,
  goalStateParts,
  goalStatusLabel,
  goalStatusTone,
  isLongObjective,
  lifecycleCommandOf,
  PAUSE_GOAL_COMMAND,
} from '../_lib/goalCommands';
import { recordGoalCriteria } from '../_lib/goalCriteriaStore';
import { EditGoalDialog } from './EditGoalDialog';
import { GoalCriteriaChecklist } from './GoalCriteriaChecklist';
import { goalTab } from './GoalPanel';
import { RemoveGoalDialog } from './RemoveGoalDialog';
import { useGoalActivityAction } from './useGoalActivityAction';

/**
 * The goal group's body in the activity dock: the objective this session is
 * working to, where it stands, and what a reader can do about it.
 *
 * A session holds one goal, so the group is one row rather than a list. The row
 * exists because a goal only the terminal can see is a goal the cockpit's
 * reader has to take on trust: it shapes every turn, it outlives the mode that
 * set it, and until now it left no trace in the browser.
 *
 * Pause, resume, edit and remove sit behind a kebab for the same reason the
 * session rail's do. They are deliberate acts on work the agent is part-way
 * through, and a button sitting under the pointer beside a row that updates on
 * its own is one misclick away from ending a turn. The menu offers pause or
 * resume only where the session would accept it, so it never shows an action
 * that answers with an error.
 *
 * The group declares `hideWhenEmpty`, so a session with no goal drops the whole
 * frame and this component never mounts. Reaching the fallback below therefore
 * means the opposite of "no goal": the session published something and this
 * page could not read it.
 */

/** What the row is doing: showing itself, its menu, an edit, or asking before a clear. */
type RowMode = 'view' | 'menu' | 'edit' | 'confirm';

export function GoalActivitySection(props: WebPluginSlotProps) {
  return <GoalRow key={props.sessionId ?? 'none'} {...props} />;
}

function GoalRow(props: WebPluginSlotProps) {
  const { sessionId } = props;
  const t = useT();
  const [mode, setMode] = useState<RowMode>('view');
  const [expanded, setExpanded] = useState(false);
  const { view, criteriaView, rawCriteria, send, pending, error, clearError } = useGoalActivityAction(props, () =>
    setMode('view'),
  );
  useEffect(() => {
    if (sessionId !== null) recordGoalCriteria(sessionId, rawCriteria);
  }, [sessionId, rawCriteria]);
  const notice = pending
    ? t('goal.ui.waitingForGoalUpdate', 'Waiting for the goal to update…')
    : error
      ? t(
          'goal.ui.goalChangeNotConfirmed',
          'The goal change could not be confirmed. Check the goal before trying again.',
        )
      : undefined;
  if (!view)
    return (
      <EmptyState
        data-testid="activity-goal-unavailable"
        size="inline"
        title={t('goal.ui.goalStatusUnavailable', 'Goal status unavailable')}
      />
    );
  const { status, detail } = goalStateParts(view.state);
  const lifecycle = lifecycleCommandOf(status);
  const long = isLongObjective(view.objective);

  return (
    // Not `activity-goal`: the dock already puts that on the group frame this
    // renders inside, and two of them make every locator ambiguous.
    <div data-testid="activity-goal-row" className="flex flex-col gap-1 px-1">
      <div className="flex min-w-0 items-center gap-2">
        <span data-testid="activity-goal-state" className="flex min-w-0 flex-1 items-center gap-2">
          <Badge data-testid="activity-goal-status" tone={goalStatusTone(status)} size="sm">
            {goalStatusLabel(t, status)}
          </Badge>
          {detail === '' ? null : <span className="truncate text-sm tabular-nums text-po-dim">{detail}</span>}
        </span>
        <Button
          variant="ghost"
          size="xs"
          data-testid="activity-goal-open"
          onClick={() => props.openTransientTab(goalTab())}
        >
          {t('goal.ui.openGoal', 'Open goal')}
        </Button>
        <DropdownMenu
          open={mode === 'menu'}
          onOpenChange={(next: boolean) =>
            setMode((current) => (next ? 'menu' : current === 'menu' ? 'view' : current))
          }
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              data-testid="activity-goal-menu"
              title={t('goal.ui.goalActions', 'Goal actions')}
              aria-label={t('goal.ui.goalActions', 'Goal actions')}
              disabled={props.canInteract === false || sessionId === null || pending}
              className="shrink-0 text-po-dim hover:bg-po-deep hover:text-po-hi data-[state=open]:bg-po-deep data-[state=open]:text-po-hi"
            >
              <KebabIcon className="h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent data-testid="activity-goal-menu-list">
            {lifecycle === undefined ? null : (
              <DropdownMenuItem
                data-testid={lifecycle === PAUSE_GOAL_COMMAND ? 'activity-goal-pause' : 'activity-goal-resume'}
                onSelect={() => send(lifecycle)}
              >
                {lifecycle === PAUSE_GOAL_COMMAND ? t('goal.ui.pause', 'Pause') : t('goal.ui.resume', 'Resume')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              data-testid="activity-goal-edit"
              onSelect={() => {
                clearError();
                setMode('edit');
              }}
            >
              {t('goal.ui.edit', 'Edit')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              data-testid="activity-goal-remove"
              onSelect={() => {
                clearError();
                setMode('confirm');
              }}
            >
              {t('goal.ui.remove', 'Remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p
        data-testid="activity-goal-objective"
        className={`whitespace-pre-wrap break-words text-base text-po-hi ${long && !expanded ? 'line-clamp-4' : ''}`}
      >
        {view.objective}
      </p>
      {long ? (
        <button
          type="button"
          data-testid="activity-goal-expand"
          aria-expanded={expanded}
          className="self-start text-sm text-po-dim underline-offset-2 hover:text-po-hi hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('goal.ui.showLess', 'Show less') : t('goal.ui.showMore', 'Show more')}
        </button>
      ) : null}
      {criteriaView ? <GoalCriteriaChecklist view={criteriaView} /> : null}

      {mode !== 'edit' && mode !== 'confirm' && notice ? (
        <p role="status" className="text-sm text-po-dim">
          {notice}
        </p>
      ) : null}
      {/* Mounted only while open, so the form opens on the objective the session
          is reporting now rather than the one it reported when the dock did. */}
      {mode === 'edit' ? (
        <EditGoalDialog
          open
          objective={view.objective}
          budgetHint={budgetHintOf(view.state)}
          criteria={criteriaView?.criteria}
          onSubmit={send}
          pending={pending}
          notice={notice}
          onCancel={() => {
            clearError();
            setMode('view');
          }}
        />
      ) : null}
      <RemoveGoalDialog
        objective={view.objective}
        open={mode === 'confirm'}
        onConfirm={() => send(CLEAR_GOAL_COMMAND)}
        pending={pending}
        notice={notice}
        onCancel={() => {
          clearError();
          setMode('view');
        }}
      />
    </div>
  );
}
