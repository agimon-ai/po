import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { EmptyState, ListRow, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { parsePlanStatus, PLAN_SAVE_STATUS_KEY, PLAN_STATUS_KEY } from '../../../../../../types/planApi';
import { planTab } from './PlanPanel.native';

/** The document row, not its group header, is the way into a saved plan. */
export function PlanActivitySection({ sessionId, statuses, openTransientTab }: WebPluginSlotProps) {
  const t = useT();
  const raw = statuses[PLAN_STATUS_KEY];
  const view = parsePlanStatus(raw);
  const saveFailed = statuses[PLAN_SAVE_STATUS_KEY] === 'failed';
  const failedCopy = t('plan.ui.latestPlanUnavailable', 'The latest plan is unavailable.');
  if (!view)
    return (
      <EmptyState
        testID="activity-summary-plan"
        size="inline"
        title={
          raw === undefined ? t('plan.ui.noPlanYet', 'No plan yet') : t('plan.ui.planUnavailable', 'Plan unavailable')
        }
        description={
          raw !== undefined
            ? saveFailed
              ? failedCopy
              : undefined
            : t(
                'plan.ui.poWritesAPlanHereInPlanModeAndYouCanReadOrEditItBeforeWorkStarts',
                'Po writes a plan here in Plan mode, and you can read or edit it before work starts.',
              )
        }
      />
    );
  return (
    <View testID="activity-plan">
      <ListRow
        title={view.title}
        description={view.stamp || undefined}
        {...(sessionId === null
          ? { disabled: true }
          : { disclosure: true, onPress: () => openTransientTab(planTab()) })}
      />
      {saveFailed ? <Text style={styles.meta}>{failedCopy}</Text> : null}
      {sessionId !== null ? (
        <Text style={styles.meta}>
          {t(
            'plan.ui.openToReadOrEditTheAgentReadsWhatYouSave',
            'open to read or edit; the agent reads what you save.',
          )}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
