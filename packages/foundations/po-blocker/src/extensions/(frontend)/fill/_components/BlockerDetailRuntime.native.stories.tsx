import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ComponentProps } from 'react';
import { ScrollView } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { BlockerDecisions } from './BlockersFill.native';

type Props = ComponentProps<typeof BlockerDecisions>;
const meta = {
  title: 'Native/Home/Blockers/DetailRuntime',
  component: BlockerDecisions,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const request = { sessionId: 'release', requestId: 'notes', revision: 3 };
const snapshotAt = (revision: number) => async () => ({
  coverage: 'complete',
  items: [
    {
      id: 'notes',
      sessionId: 'release',
      revision,
      action: 'Version 2 adds offline reading. Save an article to read it without a connection.',
      impact: 'Publication is paused. Other release checks can continue.',
      decision: 'Publish release notes?',
      category: 'decision',
      createdAt: 1_798_848_000_000,
      state: 'open',
      owner: 'Studio · Release · Tuck',
      affectedCount: 1,
      canRetry: false,
      canResolve: true,
    },
  ],
});
const current = { sessionId: null, requestIntent: request, homeInvoke: snapshotAt(3) } as unknown as Props;
const newer = { sessionId: null, requestIntent: request, homeInvoke: snapshotAt(4) } as unknown as Props;

function Frame({ dark = false, stale = false }: { dark?: boolean; stale?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen}>
        <BlockerDecisions {...(stale ? newer : current)} />
      </ScrollView>
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <Frame /> };
export const Detail = { render: () => <Frame /> };
export const DetailDark = { render: () => <Frame dark /> };
export const Changed = { render: () => <Frame stale /> };
const styles = StyleSheet.create((theme) => ({
  screen: { width: 360, height: 800, backgroundColor: theme.colors.bg },
}));
