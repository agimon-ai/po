import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { QueueSheet } from './QueueSheet';

export const meta = { title: 'Native/Session/QueueSheet', tags: ['style-system', 'native'] };
export default meta;

const entries = [
  { kind: 'queued' as const, id: 'q1', text: 'After this, run the full test suite.', disposition: 'pending' as const },
  {
    kind: 'queued' as const,
    id: 'q2',
    text: 'Then summarise what changed in the release notes.',
    disposition: 'pending' as const,
  },
  { kind: 'queued' as const, id: 'q3', text: 'Ping me when it is done.', disposition: 'handoff' as const },
];
const noop = async () => undefined;

function preview(options: { theme: 'light' | 'dark'; paused?: boolean; error?: string; open?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(options.theme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <QueueSheet
          count={4}
          entries={entries}
          paused={options.paused === true}
          operationId={options.paused ? undefined : 'run-1'}
          defaultOpen={options.open !== false}
          {...(options.error ? { initialError: options.error } : {})}
          onDelete={noop}
          onClear={noop}
          onPromote={noop}
          onResume={noop}
        />
      </View>
    </PoNativeProvider>
  );
}

export const Active = { render: () => preview({ theme: 'light' }) };
export const Paused = { render: () => preview({ theme: 'light', paused: true }) };
export const DeliveryError = {
  render: () => preview({ theme: 'light', error: 'The session did not acknowledge in time. Nothing was sent twice.' }),
};
export const Dark = { render: () => preview({ theme: 'dark' }) };
export const Collapsed = { render: () => preview({ theme: 'light', open: false }) };

const styles = StyleSheet.create((theme) => ({
  screen: {
    minHeight: 720,
    justifyContent: 'flex-end',
    paddingBottom: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
}));
