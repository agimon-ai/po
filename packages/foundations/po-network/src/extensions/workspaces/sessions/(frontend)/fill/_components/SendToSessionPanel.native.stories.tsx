/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The phone's "Send to session…" page of the composer's Insert sheet. No
 * approved native target exists yet, so these stay mockups; the web design of
 * record is SessionMessagingDesign in po-web-dashboard.
 */
import type { WebPluginSessionOption } from '@agimon-ai/po-core/native';
import { PoNativeProvider, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { SendToSessionView, type SendToSessionViewProps } from './SendToSessionPanel.native';

const sessions: readonly WebPluginSessionOption[] = [
  { id: 'session-2', name: 'Release notes', detail: 'po-studio · Writing a reply', state: 'running' },
  { id: 'session-3', name: 'Billing fix', detail: 'po-studio · Waiting for you', state: 'waiting' },
  { id: 'session-4', name: 'Design pass', detail: 'site · Done 4m ago', state: 'idle' },
];

function Panel({ scheme = 'dark', ...props }: Partial<SendToSessionViewProps> & { scheme?: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Sheet open>
          <SheetContent>
            <SendToSessionView
              sessions={sessions}
              to={undefined}
              busy={false}
              error=""
              onPick={() => undefined}
              onSend={() => undefined}
              {...props}
            />
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Session/SendToSessionPanel (native)',
  tags: ['style-system', 'native', 'mockup'],
};

export default meta;

export const Playground = { render: () => <Panel /> };
export const PlaygroundLight = { render: () => <Panel scheme="light" /> };
export const Picked = { render: () => <Panel to="session-2" /> };
export const Sending = { render: () => <Panel to="session-2" busy /> };
export const Refused = {
  render: () => <Panel to="session-4" error="That session is not running. Open it to wake it, then send again." />,
};
export const Empty = { render: () => <Panel sessions={[]} /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
}));
