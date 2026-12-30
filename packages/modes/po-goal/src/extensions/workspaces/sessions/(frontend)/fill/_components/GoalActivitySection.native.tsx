import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  EmptyState,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  KebabIcon,
  Input,
  Label,
  ListRow,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBody,
  Textarea,
  ChevronRightIcon,
  Progress,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { MAX_GOAL_CRITERIA } from '../../../../../../types/goal';
import { type GoalCriteriaStatusView, goalCriterionState } from '../../../../../../types/goalView';
import {
  budgetHintOf,
  CLEAR_GOAL_COMMAND,
  criteriaLineCount,
  criterionStateLabel,
  criterionStateTone,
  editGoalCommand,
  formatCriteriaLines,
  goalBudgetProgress,
  goalStateParts,
  goalStatusLabel,
  goalStatusTone,
  isLongObjective,
  hasUnmetCriteria,
  lifecycleCommandOf,
  PAUSE_GOAL_COMMAND,
} from '../_lib/goalCommands';
import { recordGoalCriteria } from '../_lib/goalCriteriaStore.native';
import { goalTab } from './GoalPanel.native';
import { useGoalActivityAction } from './useGoalActivityAction';

/** The Definition of Done under the objective, as the web row draws it: a count pill opening onto c1..cn. */
export function GoalCriteriaChecklist({ view, defaultOpen }: { view: GoalCriteriaStatusView; defaultOpen?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen ?? hasUnmetCriteria(view));
  const score = view.lastReview?.score;
  return (
    <View testID="activity-goal-criteria" style={styles.criteria}>
      <Button
        variant="ghost"
        size="sm"
        testID="activity-goal-criteria-toggle"
        style={styles.criteriaToggle}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
      >
        {score === undefined
          ? t('goal.ui.criteriaCount', '{count} done criteria', { count: view.criteria.length })
          : `${t('goal.ui.criteriaCount', '{count} done criteria', { count: view.criteria.length })} · ${t('goal.ui.lastScore', 'Last score {score}/10', { score })}`}
      </Button>
      {open
        ? view.criteria.map(({ id, text }) => {
            const state = goalCriterionState(view, id);
            return (
              <View key={id} testID={`activity-goal-criterion-${id}`} style={styles.criterion}>
                <Text style={styles.criterionId}>{id}</Text>
                <Text style={styles.criterionText}>{text}</Text>
                <Badge tone={criterionStateTone(state)} size="xs">
                  {criterionStateLabel(t, state)}
                </Badge>
              </View>
            );
          })
        : null}
    </View>
  );
}

export function GoalSheet({
  objective,
  state,
  criteria,
  mode,
  submit,
  close,
  notice,
  pending,
}: {
  objective: string;
  state: string;
  criteria?: readonly { text: string }[];
  mode: 'edit' | 'confirm';
  submit: (command: string) => void;
  close: () => void;
  notice?: string;
  pending: boolean;
}) {
  const t = useT();
  const [draft, setDraft] = useState(objective);
  const [budget, setBudget] = useState('');
  const [done, setDone] = useState(() => formatCriteriaLines(criteria));
  const command = editGoalCommand(draft, budget, done, (criteria?.length ?? 0) > 0);
  const doneCount = criteriaLineCount(done);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>
            {mode === 'edit' ? t('goal.ui.editGoal', 'Edit goal') : t('goal.ui.removeGoal', 'Remove goal')}
          </SheetTitle>
        </SheetHeader>
        <SheetBody>
          {mode === 'edit' ? (
            <>
              <Text style={styles.meta}>
                {t(
                  'goal.ui.thisReplacesTheObjectiveTheAgentIsWorkingToItTakesEffectOnTheNextTurn',
                  'This replaces the objective the agent is working to. It takes effect on the next turn.',
                )}
              </Text>
              <Label>{t('goal.ui.objective', 'Objective')}</Label>
              <Textarea
                accessibilityLabel={t('goal.ui.objective', 'Objective')}
                value={draft}
                onChangeText={setDraft}
                numberOfLines={8}
                disabled={pending}
              />
              <Label>{t('goal.ui.definitionOfDone', 'Definition of Done')}</Label>
              <Text style={styles.meta}>
                {t(
                  'goal.ui.definitionOfDoneHint',
                  'One criterion per line. The reviewer checks each one before the goal can complete.',
                )}
              </Text>
              <Textarea
                testID="goal-edit-done"
                accessibilityLabel={t('goal.ui.definitionOfDone', 'Definition of Done')}
                value={done}
                onChangeText={setDone}
                numberOfLines={4}
                disabled={pending}
              />
              <Text
                testID="goal-edit-done-count"
                style={[styles.count, doneCount > MAX_GOAL_CRITERIA ? styles.overLimit : undefined]}
              >
                {`${doneCount}/${MAX_GOAL_CRITERIA}`}
              </Text>
              <Label>{t('goal.ui.tokenBudget', 'Token budget')}</Label>
              <Input
                accessibilityLabel={t('goal.ui.tokenBudget', 'Token budget')}
                value={budget}
                disabled={pending}
                onChangeText={setBudget}
                placeholder={
                  budgetHintOf(state) === ''
                    ? t('goal.ui.noneLeaveBlankToKeepItThatWay', 'None. Leave blank to keep it that way.')
                    : t('goal.ui.keepBudget', '{budget}. Leave blank to keep it.', { budget: budgetHintOf(state) })
                }
              />
              <Text style={styles.preview} numberOfLines={3}>
                {command ?? t('goal.ui.nothingToSend', 'Nothing to send')}
              </Text>
            </>
          ) : (
            <Text style={styles.meta}>
              {t(
                'goal.ui.removeGoalExplanation',
                "This ends {objective} and stops the current turn. It is archived to this repository's goal history, where it can be restarted.",
                { objective },
              )}
            </Text>
          )}
          {notice ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {notice}
            </Text>
          ) : null}
          <View style={styles.actions}>
            <Button variant="ghost" onPress={close} disabled={pending}>
              {t('goal.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant={mode === 'edit' ? 'primary' : 'danger'}
              disabled={pending || (mode === 'edit' && command === undefined)}
              onPress={() => {
                const value = mode === 'edit' ? command : CLEAR_GOAL_COMMAND;
                if (value) submit(value);
              }}
            >
              {mode === 'edit' ? t('goal.ui.save', 'Save') : t('goal.ui.remove', 'Remove')}
            </Button>
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Reads the same status and sends the same validated commands as the cockpit. */
export function GoalActivitySection(props: WebPluginSlotProps) {
  return <GoalRow key={props.sessionId ?? 'none'} {...props} />;
}

function GoalRow(props: WebPluginSlotProps) {
  const { sessionId } = props;
  const t = useT();
  const [mode, setMode] = useState<'edit' | 'confirm'>();
  const [expanded, setExpanded] = useState(false);
  const { view, criteriaView, rawCriteria, send, pending, error, clearError } = useGoalActivityAction(props, () =>
    setMode(undefined),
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
        testID="activity-goal-unavailable"
        size="inline"
        title={t('goal.ui.goalStatusUnavailable', 'Goal status unavailable')}
      />
    );
  const { status, detail } = goalStateParts(view.state);
  const lifecycle = lifecycleCommandOf(status);
  const long = isLongObjective(view.objective);
  const budget = goalBudgetProgress(view.state);

  return (
    <View testID="activity-goal-row">
      <ListRow
        title={
          <View style={styles.state}>
            <Badge testID="activity-goal-status" tone={goalStatusTone(status)} size="sm">
              {goalStatusLabel(t, status)}
            </Badge>
            {detail === '' ? null : (
              <Text style={styles.meta} numberOfLines={1}>
                {detail}
              </Text>
            )}
          </View>
        }
        description={
          <Text
            testID="activity-goal-objective"
            style={styles.objective}
            numberOfLines={long && !expanded ? 4 : undefined}
          >
            {view.objective}
          </Text>
        }
        trailing={
          <DropdownMenu>
            <DropdownMenuTrigger
              variant="ghost"
              size="icon"
              accessibilityLabel={t('goal.ui.goalActions', 'Goal actions')}
              disabled={props.canInteract === false || sessionId === null || pending}
            >
              <KebabIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {lifecycle === undefined ? null : (
                <DropdownMenuItem onSelect={() => send(lifecycle)}>
                  {lifecycle === PAUSE_GOAL_COMMAND ? t('goal.ui.pause', 'Pause') : t('goal.ui.resume', 'Resume')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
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
                onSelect={() => {
                  clearError();
                  setMode('confirm');
                }}
              >
                {t('goal.ui.remove', 'Remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      {long ? (
        <Button
          variant="ghost"
          size="sm"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
        >
          {expanded ? t('goal.ui.showLess', 'Show less') : t('goal.ui.showMore', 'Show more')}
        </Button>
      ) : null}
      {budget ? (
        <View style={styles.budget}>
          <Progress label={t('goal.ui.tokenBudget', 'Token budget')} value={budget.value} max={budget.max} />
        </View>
      ) : null}
      {criteriaView ? <GoalCriteriaChecklist view={criteriaView} /> : null}
      <Button
        variant="ghost"
        testID="activity-goal-open"
        style={styles.open}
        onPress={() => props.openTransientTab(goalTab())}
      >
        <Text style={styles.openLabel}>{t('goal.ui.openGoal', 'Open goal')}</Text>
        <ChevronRightIcon size={16} color="faint" />
      </Button>
      {!mode && notice ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {notice}
        </Text>
      ) : null}
      {mode && sessionId !== null ? (
        <GoalSheet
          key={mode}
          objective={view.objective}
          state={view.state}
          criteria={criteriaView?.criteria}
          mode={mode}
          notice={notice}
          pending={pending}
          close={() => {
            setMode(undefined);
            clearError();
          }}
          submit={send}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  objective: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  state: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  budget: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2) },
  // Its own padding and border would otherwise indent the label past the rows below it.
  criteriaToggle: { paddingHorizontal: 0, borderWidth: 0 },
  criteria: { gap: theme.spacing(1), alignItems: 'flex-start', paddingHorizontal: theme.spacing(4) },
  open: {
    minHeight: 44,
    marginTop: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    borderRadius: 0,
    borderTopColor: theme.colors.border,
  },
  openLabel: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  criterion: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2), alignSelf: 'stretch' },
  criterionId: {
    width: theme.spacing(6),
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  criterionText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  count: {
    alignSelf: 'flex-end',
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontVariant: ['tabular-nums'],
    color: theme.colors.dim,
  },
  overLimit: { color: theme.colors.red },
  preview: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
