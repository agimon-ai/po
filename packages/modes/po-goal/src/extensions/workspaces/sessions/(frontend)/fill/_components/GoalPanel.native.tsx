import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  EditIcon,
  EmptyState,
  fontOf,
  PlusIcon,
  Progress,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Textarea,
  TrashIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { MAX_CRITERION_LENGTH, MAX_GOAL_CRITERIA, MAX_OBJECTIVE_LENGTH } from '../../../../../../types/goal';
import { goalCriterionState } from '../../../../../../types/goalView';
import {
  criterionStateLabel,
  criterionStateTone,
  goalBudgetProgress,
  type GoalDraft,
  goalDraftCommand,
  goalStateParts,
  goalStatusLabel,
  goalStatusTone,
  lifecycleCommandOf,
  PAUSE_GOAL_COMMAND,
} from '../_lib/goalCommands';
import { recordGoalCriteria } from '../_lib/goalCriteriaStore.native';
import { useGoalActivityAction } from './useGoalActivityAction';

const GOAL_TAB_ID = 'goal-document';

export function goalTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: GOAL_TAB_ID,
    label: 'Goal',
    translateLabel: (t: (key: string, fallback: string) => string) => t('goal.ui.goal', 'Goal'),
    panel: GoalPanel,
  };
}

/** The goal's own screen, mirroring the cockpit's Open goal tab. Edits and confirmations open in a sheet. */
export function GoalPanel(props: WebPluginSlotProps) {
  return <SessionGoal key={props.sessionId ?? 'none'} {...props} />;
}

function SessionGoal(props: WebPluginSlotProps) {
  const { sessionId, setTabHeader, closeTransientTab } = props;
  const t = useT();
  // The baseline is the goal the draft was opened on, so a change made elsewhere is never overwritten.
  const [active, setActive] = useState<{ draft: GoalDraft; baseline: string }>();
  const { view, criteriaView, rawCriteria, send, pending, error, clearError } = useGoalActivityAction(props, () => {
    if (active?.draft.kind === 'goal') closeTransientTab(GOAL_TAB_ID);
    setActive(undefined);
  });
  useEffect(() => {
    if (sessionId !== null) recordGoalCriteria(sessionId, rawCriteria);
  }, [sessionId, rawCriteria]);

  const status = view === undefined ? undefined : goalStateParts(view.state).status;
  useEffect(() => {
    if (!setTabHeader) return;
    setTabHeader(
      status === undefined
        ? {}
        : {
            action: (
              <Badge tone={goalStatusTone(status)} size="sm">
                {goalStatusLabel(t, status)}
              </Badge>
            ),
          },
    );
  }, [setTabHeader, status, t]);

  if (!view || status === undefined)
    return <EmptyState size="page" title={t('goal.ui.goalStatusUnavailable', 'Goal status unavailable')} />;

  const { detail } = goalStateParts(view.state);
  const lifecycle = lifecycleCommandOf(status);
  const budget = goalBudgetProgress(view.state);
  const writable = props.canInteract !== false && sessionId !== null;
  const rows = criteriaView?.criteria.map(({ text }) => text) ?? [];
  const baseline = JSON.stringify([view.objective, rows]);
  const notice = pending
    ? t('goal.ui.waitingForGoalUpdate', 'Waiting for the goal to update…')
    : error
      ? t(
          'goal.ui.goalChangeNotConfirmed',
          'The goal change could not be confirmed. Check the goal before trying again.',
        )
      : undefined;
  const edit = t('goal.ui.edit', 'Edit');
  const remove = t('goal.ui.remove', 'Remove');
  const tokenBudget = t('goal.ui.tokenBudget', 'Token budget');
  const start = (draft: GoalDraft) => {
    clearError();
    setActive({ draft, baseline });
  };

  return (
    <View testID="goal-panel" style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        {!active && notice ? (
          <Text accessibilityLiveRegion="polite" style={styles.meta}>
            {notice}
          </Text>
        ) : null}
        <View style={styles.card}>
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={styles.title}>
              {t('goal.ui.objective', 'Objective')}
            </Text>
            {writable ? (
              <Button
                variant="ghost"
                testID="goal-edit-objective"
                style={styles.textAction}
                disabled={pending}
                onPress={() => start({ kind: 'objective', text: view.objective })}
              >
                <EditIcon size={16} />
                {edit}
              </Button>
            ) : null}
          </View>
          <Text selectable style={styles.body}>
            {view.objective}
          </Text>
        </View>

        <View style={styles.card}>
          <View style={styles.heading}>
            <View style={styles.titleGroup}>
              <Text accessibilityRole="header" style={styles.title}>
                {t('goal.ui.definitionOfDone', 'Definition of Done')}
              </Text>
              <Text style={styles.meta}>
                {rows.length === 1
                  ? t('goal.ui.singleCriterion', '1 criterion')
                  : t('goal.ui.criteriaTotal', '{count} criteria', { count: rows.length })}
              </Text>
            </View>
            {writable && rows.length > 0 ? (
              <Button
                variant="ghost"
                testID="goal-clear-criteria"
                style={styles.textAction}
                disabled={pending}
                onPress={() => start({ kind: 'clear' })}
              >
                {t('goal.ui.removeAll', 'Remove all')}
              </Button>
            ) : null}
          </View>
          {criteriaView?.criteria.map(({ id, text }, index) => {
            const state = goalCriterionState(criteriaView, id);
            return (
              <View key={id} testID={`goal-criterion-${id}`} style={[styles.criterion, index > 0 && styles.divided]}>
                <Text style={styles.criterionId}>{id}</Text>
                <View style={styles.criterionBody}>
                  <Text style={styles.body}>{text}</Text>
                  <View style={styles.criterionActions}>
                    <Badge tone={criterionStateTone(state)} size="xs" style={styles.criterionState}>
                      {criterionStateLabel(t, state)}
                    </Badge>
                    {writable ? (
                      <>
                        <Button
                          variant="ghost"
                          size="icon-md"
                          style={styles.iconAction}
                          accessibilityLabel={`${edit} ${id}`}
                          disabled={pending}
                          onPress={() => start({ kind: 'criterion', index, text })}
                        >
                          <EditIcon size={18} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-md"
                          style={styles.iconAction}
                          accessibilityLabel={`${remove} ${id}`}
                          disabled={pending}
                          onPress={() => start({ kind: 'remove', index })}
                        >
                          <TrashIcon size={18} color="red" />
                        </Button>
                      </>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {writable && rows.length < MAX_GOAL_CRITERIA ? (
            <Button
              testID="goal-add-criterion"
              style={styles.add}
              disabled={pending}
              onPress={() => start({ kind: 'criterion', index: rows.length, text: '' })}
            >
              <PlusIcon size={16} />
              {t('goal.ui.addCriterion', 'Add criterion')}
            </Button>
          ) : null}
        </View>

        <View style={styles.card}>
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={styles.title}>
              {tokenBudget}
            </Text>
            <Text style={styles.meta}>{budget ? detail : t('goal.ui.none', 'None')}</Text>
          </View>
          {budget ? <Progress label={tokenBudget} value={budget.value} max={budget.max} /> : null}
        </View>
        {writable ? <Text style={styles.meta}>{t('goal.ui.nextTurn', 'Changes take effect next turn')}</Text> : null}
      </ScrollView>

      {writable ? (
        <View style={styles.footer}>
          {lifecycle === undefined ? null : (
            <Button
              testID="goal-lifecycle"
              style={styles.footerAction}
              disabled={pending}
              onPress={() => send(lifecycle)}
            >
              {lifecycle === PAUSE_GOAL_COMMAND ? t('goal.ui.pause', 'Pause') : t('goal.ui.resume', 'Resume')}
            </Button>
          )}
          <Button
            variant="danger-outline"
            testID="goal-remove"
            style={styles.footerAction}
            disabled={pending}
            onPress={() => start({ kind: 'goal' })}
          >
            {t('goal.ui.removeGoal', 'Remove goal')}
          </Button>
        </View>
      ) : null}

      {active && writable ? (
        <GoalDraftSheet
          draft={active.draft}
          objective={view.objective}
          rows={rows}
          stale={active.baseline !== baseline && !pending}
          pending={pending}
          notice={notice}
          onChange={(draft) => setActive({ ...active, draft })}
          onSubmit={send}
          onClose={() => {
            clearError();
            setActive(undefined);
          }}
        />
      ) : null}
    </View>
  );
}

/** One sheet for every change: a text field for the objective or a criterion, a question before a removal. */
export function GoalDraftSheet({
  draft,
  objective,
  rows,
  stale,
  pending,
  notice,
  onChange,
  onSubmit,
  onClose,
}: {
  draft: GoalDraft;
  objective: string;
  rows: readonly string[];
  stale: boolean;
  pending: boolean;
  notice?: string;
  onChange: (draft: GoalDraft) => void;
  onSubmit: (command: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const command = stale ? undefined : goalDraftCommand(draft, objective, rows);
  const editing = draft.kind === 'objective' || draft.kind === 'criterion';
  const field = draft.kind === 'objective' ? t('goal.ui.objective', 'Objective') : t('goal.ui.criterion', 'Criterion');
  const title = editing
    ? draft.kind === 'criterion' && draft.index === rows.length
      ? t('goal.ui.addCriterion', 'Add criterion')
      : field
    : draft.kind === 'goal'
      ? t('goal.ui.removeGoal', 'Remove goal')
      : draft.kind === 'clear'
        ? t('goal.ui.clearCriteria', 'Remove all criteria?')
        : t('goal.ui.removeCriterion', 'Remove this criterion?');
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          {editing ? (
            <>
              <Textarea
                testID="goal-draft"
                accessibilityLabel={field}
                value={draft.text}
                onChangeText={(text) => onChange({ ...draft, text })}
                numberOfLines={draft.kind === 'objective' ? 6 : 3}
                maxLength={draft.kind === 'objective' ? MAX_OBJECTIVE_LENGTH : MAX_CRITERION_LENGTH}
                disabled={pending}
              />
              {draft.kind === 'criterion' ? (
                <Text style={styles.meta}>
                  {t('goal.ui.uniqueCriterion', 'Enter one unique criterion on a single line.')}
                </Text>
              ) : null}
            </>
          ) : draft.kind === 'goal' ? (
            <Text style={styles.body}>
              {t(
                'goal.ui.removeGoalExplanation',
                "This ends {objective} and stops the current turn. It is archived to this repository's goal history, where it can be restarted.",
                { objective },
              )}
            </Text>
          ) : draft.kind === 'remove' ? (
            <Text style={styles.body}>{rows[draft.index]}</Text>
          ) : null}
          {stale || notice ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {stale ? t('goal.ui.stale', 'The goal changed. Cancel this edit and review the latest goal.') : notice}
            </Text>
          ) : null}
          <View style={styles.sheetActions}>
            <Button variant="ghost" style={styles.textAction} disabled={pending} onPress={onClose}>
              {t('goal.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant={editing ? 'primary' : 'danger'}
              testID="goal-draft-submit"
              style={styles.textAction}
              disabled={pending || command === undefined}
              onPress={() => {
                if (command !== undefined) onSubmit(command);
              }}
            >
              {editing ? t('goal.ui.save', 'Save') : t('goal.ui.remove', 'Remove')}
            </Button>
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.bg },
  scroll: { flex: 1 },
  content: { padding: theme.spacing(4), gap: theme.spacing(4) },
  card: {
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    minHeight: 44,
  },
  titleGroup: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontVariant: ['tabular-nums'],
    color: theme.colors.dim,
  },
  criterion: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2), paddingTop: theme.spacing(3) },
  divided: { borderTopWidth: 1, borderTopColor: theme.colors.border },
  criterionId: {
    minWidth: theme.spacing(6),
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.green,
  },
  criterionBody: { flex: 1, minWidth: 0 },
  criterionActions: { flexDirection: 'row', alignItems: 'center', minHeight: 44 },
  criterionState: { alignSelf: 'center', marginRight: 'auto' },
  iconAction: { width: 44, height: 44 },
  textAction: { minHeight: 44 },
  add: { alignSelf: 'flex-start', minHeight: 44 },
  footer: {
    flexDirection: 'row',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  footerAction: { flex: 1, minHeight: 44 },
  sheetActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
}));
