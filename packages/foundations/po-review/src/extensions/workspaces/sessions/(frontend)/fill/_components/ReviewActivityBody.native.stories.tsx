/*
 * Plain CSF objects; each card stands in for the native activity group frame (icon, name, chevron).
 */
import { t } from '@agimon-ai/po-core/native';
import { ChevronRightIcon, PoNativeProvider, ShieldIcon, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fixtures, resolveAct } from './review.fixture';
import { ReviewActivityBodyView } from './ReviewActivityBody.native';
import { ReviewTabView } from './ReviewTab.native';

const meta = {
  title: 'Review/ReviewActivityBody (native)',
  component: ReviewActivityBodyView,
  tags: ['style-system', 'native'],
};

export default meta;

function Card({ children }: { children: ReactNode }) {
  return (
    <PoNativeProvider>
      <View style={styles.page}>
        <View style={styles.card}>
          <View style={styles.heading}>
            <ShieldIcon />
            <Text style={styles.title}>Review</Text>
            <ChevronRightIcon />
          </View>
          {children}
        </View>
      </View>
    </PoNativeProvider>
  );
}

const card = (view: (typeof fixtures)[keyof typeof fixtures]) => () => (
  <Card>
    <ReviewActivityBodyView view={view} t={t} />
  </Card>
);

export const CardAllClear = { render: card(fixtures.allClear) };
export const CardWorkingOnItsOwn = { render: card(fixtures.workingOnItsOwn) };
export const CardOptionalSuggestions = { render: card(fixtures.optionalSuggestions) };
export const CardNeedsYou = { render: card(fixtures.needsYou) };
export const CardRunaway = { render: card(fixtures.runaway) };
export const CardGoalWaits = { render: card(fixtures.goalWaits) };
export const CardOff = { render: card(fixtures.off) };
export const TabPhone = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.page}>
        <ReviewTabView view={fixtures.needsYou} access="interactive" act={resolveAct} />
      </View>
    </PoNativeProvider>
  ),
};
export const TabDormant = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.page}>
        <ReviewTabView view={fixtures.needsYou} access="dormant" act={resolveAct} />
      </View>
    </PoNativeProvider>
  ),
};
export const TabSuggestionOpen = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.page}>
        <ReviewTabView view={fixtures.optionalSuggestions} access="interactive" focusId="s1" act={resolveAct} />
      </View>
    </PoNativeProvider>
  ),
};
export const TabSuggestionOpenReadOnly = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.page}>
        <ReviewTabView view={fixtures.optionalSuggestions} access="read-only" focusId="s1" act={resolveAct} />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  page: { backgroundColor: theme.colors.rail, padding: theme.spacing(4), width: 390 },
  card: {
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing(4),
  },
  heading: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  title: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
}));
