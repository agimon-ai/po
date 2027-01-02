import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { ScrollView } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ProgressProps } from '../../../types/assistantProgress';
import type {} from '../../../types/unistyles.native';
import { ProfileProgress } from './ProfileProgress.native';

const meta = {
  title: 'Native/Profile/Organization/ProgressRuntime',
  component: ProfileProgress,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const progress: ProgressProps['progress'] = {
  asOf: 1_798_848_000_000,
  timeZone: 'UTC',
  coverage: 'complete',
  today: { completedTasks: 3, verifiedRoutineCredits: 2 },
  thisWeek: { completedTasks: 17, verifiedRoutineCredits: 8 },
  outstanding: {
    inProgress: 2,
    awaitingReturn: 1,
    overdue: 0,
    actionableBlockers: 0,
    delegationSummaries: [],
    actionRefs: [
      {
        kind: 'approval',
        sessionId: 'release',
        id: 'notes',
        expectedRevision: 3,
        title: 'Publish release notes?',
        details: [
          { label: 'Destination', value: 'Public changelog' },
          { label: 'Draft', value: '42' },
        ],
        canResolve: true,
      },
      { kind: 'measurement_unavailable', positionId: 'release', count: 1 },
    ],
  },
};

function Frame({ dark = false }: { dark?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <ProfileProgress name="Tuck" role="Release" progress={progress} openActionTarget={() => undefined} />
      </ScrollView>
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <Frame /> };
export const Today = { render: () => <Frame /> };
export const TodayDark = { render: () => <Frame dark /> };
const styles = StyleSheet.create((theme) => ({
  screen: { width: 360, height: 800, backgroundColor: theme.colors.bg },
  stack: { padding: theme.spacing(4), gap: theme.spacing(3) },
}));
