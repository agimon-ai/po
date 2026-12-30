import { PoNativeProvider } from '@agimon-ai/po-native-components';
import {
  type MessageActionsSheetProps,
  MessageActionsSheet,
  SessionScreen,
  type TimelineEntry,
} from '@agimon-ai/po-native-dashboard';
import type { InstalledUserMessageAction } from '@agimon-ai/po-web-dashboard/core';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

const noop = () => {};
const ENTRIES: TimelineEntry[] = [
  {
    id: 'e1',
    role: 'user',
    text: 'Run the affected Nx lint, typecheck, build and test targets, then report what changed.',
  },
  { id: 'e2', role: 'assistant', text: 'All four targets pass. Two files changed in po-native.' },
];
const ACTIONS: InstalledUserMessageAction[] = [{ pluginId: 'prompts', id: 'save', label: 'Save as prompt', run: noop }];
const rewind = (available: boolean): MessageActionsSheetProps['rewind'] => ({
  available,
  ...(available ? {} : { reason: 'Wait for the reply to finish.' }),
  run: async () => true,
});

export const meta = {
  title: 'Native/Components/MessageActions',
  component: MessageActionsSheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function Session({
  scheme,
  message,
  canRewind = true,
}: {
  scheme: 'light' | 'dark';
  message: NonNullable<MessageActionsSheetProps['message']>;
  canRewind?: boolean;
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 390, height: 844 }}>
        <SessionScreen sessionId="s1" entries={ENTRIES} onSend={noop} composer={{ preset: 'copilot' }} />
        <MessageActionsSheet
          sessionId="s1"
          message={message}
          actions={ACTIONS}
          onClose={noop}
          onQuote={noop}
          onCopy={noop}
          rewind={rewind(canRewind)}
        />
      </View>
    </PoNativeProvider>
  );
}

const YOURS = { id: 'e1', role: 'user' as const, text: ENTRIES[0]!.text };
const REPLY = { id: 'e2', role: 'assistant' as const, text: ENTRIES[1]!.text };

export const OpenLight = { render: () => <Session scheme="light" message={YOURS} /> };
export const OpenDark = { render: () => <Session scheme="dark" message={YOURS} /> };
export const ReplyLight = { render: () => <Session scheme="light" message={REPLY} /> };
export const ReplyDark = { render: () => <Session scheme="dark" message={REPLY} /> };
export const RewindUnavailableDark = {
  render: () => <Session scheme="dark" message={REPLY} canRewind={false} />,
};
