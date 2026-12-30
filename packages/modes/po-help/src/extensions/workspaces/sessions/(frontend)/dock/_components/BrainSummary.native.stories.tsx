import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { brainSummaryView } from '../_lib/brainSummaryView';
import { BrainSummary, type BrainSummaryState } from './BrainSummary.native';
import {
  brainEmptyHealthFixture,
  brainFailingFixture,
  brainHealthyFixture,
  brainLatentFixture,
  brainProposalsFixture,
  brainSmallLatentFixture,
} from './brainSummaryFixtures';

type StoryState = 'healthy' | 'failures' | 'loading' | 'error' | 'empty';

const STATES: Record<StoryState, BrainSummaryState> = {
  healthy: {
    status: 'ready',
    view: brainSummaryView({
      health: brainHealthyFixture,
      latent: brainLatentFixture,
      proposals: brainProposalsFixture,
    }),
  },
  failures: {
    status: 'ready',
    view: brainSummaryView({ health: brainFailingFixture, latent: brainSmallLatentFixture }),
  },
  loading: { status: 'loading' },
  error: { status: 'error', message: 'Brain summary is unavailable.' },
  empty: {
    status: 'ready',
    view: brainSummaryView({ health: brainEmptyHealthFixture, latent: { kind: 'latent', nodes: [], links: [] } }),
  },
};

function Target({ scheme = 'light', state }: { scheme?: 'light' | 'dark'; state: StoryState }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <BrainSummary state={STATES[state]} />
      </View>
    </PoNativeProvider>
  );
}

const meta = { title: 'Native/Help/BrainSummary', tags: ['style-system', 'native'] };
export default meta;
export const Healthy = { render: () => <Target state="healthy" /> };
export const HealthyDark = { render: () => <Target scheme="dark" state="healthy" /> };
export const WithFailures = { render: () => <Target state="failures" /> };
export const WithFailuresDark = { render: () => <Target scheme="dark" state="failures" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const LoadingDark = { render: () => <Target scheme="dark" state="loading" /> };
export const Error = { render: () => <Target state="error" /> };
export const ErrorDark = { render: () => <Target scheme="dark" state="error" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const EmptyDark = { render: () => <Target scheme="dark" state="empty" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.rail },
}));
