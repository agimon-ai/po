import { useT } from '@agimon-ai/po-core/native';
import { Badge, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { goalCriterionState } from '../../../../../../types/goalView';
import type { ReviewDetailProps } from '../../../../../../types/reviewDetail';
import { criterionStateLabel, criterionStateTone } from '../_lib/goalCommands';
import { goalCriteria } from '../_lib/goalCriteriaStore.native';

/** Criteria met and unmet in the current goal's last review, shown inside the Review tab. */
export function GoalReviewDetail({ sessionId }: ReviewDetailProps) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const subscription = goalCriteria.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const view = useSyncExternalStore(subscribe, () => goalCriteria.select(goalCriteria.store.state, sessionId).view);
  if (!view || !view.lastReview || view.criteria.length === 0) return null;
  const score = view.lastReview.score;

  return (
    <View testID="review-detail-goal" style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerText}>{t('goal.ui.lastReviewCriteria', 'Last review criteria')}</Text>
        {score === undefined ? null : (
          <Text style={styles.scoreText}>{t('goal.ui.lastScore', 'Last score {score}/10', { score })}</Text>
        )}
      </View>
      <View testID="review-detail-goal-criteria" style={styles.list}>
        {view.criteria.map(({ id, text }) => {
          const state = goalCriterionState(view, id);
          return (
            <View key={id} testID={`review-detail-goal-criterion-${id}`} style={styles.row}>
              <Text style={styles.criterionId}>{id}</Text>
              <Text style={state === 'unmet' ? styles.criterionUnmet : styles.criterionText}>{text}</Text>
              <Badge tone={criterionStateTone(state)} size="xs">
                {criterionStateLabel(t, state)}
              </Badge>
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  container: { gap: theme.spacing(1.5), paddingTop: theme.spacing(1) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  headerText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
  scoreText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontVariant: ['tabular-nums'],
    color: theme.colors.dim,
  },
  list: { gap: theme.spacing(1) },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2) },
  criterionId: {
    width: theme.spacing(6),
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
  criterionText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
  criterionUnmet: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.hi,
  },
}));
