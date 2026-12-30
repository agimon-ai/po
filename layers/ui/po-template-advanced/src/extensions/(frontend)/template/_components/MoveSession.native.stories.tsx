import { Button, PoNativeProvider } from '@agimon-ai/po-native-components';
import { MoveSessionSheet } from '@agimon-ai/po-native-dashboard';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

const destinations = [
  { id: 'agiflow', name: 'Agiflow', root: '/Users/dev/workspace/agiflow' },
  { id: 'marketing', name: 'Po marketing', root: '/Users/dev/workspace/po-marketing' },
];
type State = 'ready' | 'empty' | 'moving' | 'error' | 'running';

/** Real picker composition with deterministic states; no transfer request is sent. */
function MoveTarget({ state = 'ready', scheme = 'light' }: { state?: State; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [open, setOpen] = useState(true);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <Button variant="outline" onPress={() => setOpen(true)}>
          Move to workspace…
        </Button>
        {open ? (
          <MoveSessionSheet
            name="agents"
            workspaceName="Platform"
            destinations={state === 'empty' ? [] : destinations}
            moving={state === 'moving'}
            blocked={state === 'running'}
            error={state === 'error' ? ' ' : undefined}
            onClose={() => setOpen(false)}
            onMove={() => undefined}
          />
        ) : null}
      </View>
    </PoNativeProvider>
  );
}

export const meta = {
  title: 'Templates/Advanced/Move session',
  component: MoveTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <MoveTarget /> };
export const Dark = { render: () => <MoveTarget scheme="dark" /> };
export const Empty = { render: () => <MoveTarget state="empty" /> };
export const Moving = { render: () => <MoveTarget state="moving" /> };
export const Failure = { render: () => <MoveTarget state="error" /> };
export const Running = { render: () => <MoveTarget state="running" /> };

const styles = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, backgroundColor: theme.colors.bg, padding: theme.spacing(4) },
}));
