import type { ChildConversationSpec, SessionLiveStatus } from '@agimon-ai/po-core/native';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { sessionStoreFor, threadStoreKey } from '@agimon-ai/po-web-dashboard/core';
import { useLayoutEffect } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { childDraftStore } from '../components/childDraftStore';
import { nativeSlotProps } from '../components/slotProps';
import { ChildConversationScreen } from './ChildConversationScreen';

export const meta = {
  title: 'Native/Session/Child conversation',
  component: ChildConversationScreen,
  tags: ['style-system', 'mockup', 'native'],
};
export { meta as default };
const status: SessionLiveStatus = {
  authorization: 'interactive',
  authGeneration: 'story',
  connection: 'connected',
  freshness: 'live',
};
function Target({
  scheme,
  quiet = false,
  small = false,
  readOnly = false,
  denied = false,
}: {
  scheme: 'light' | 'dark';
  quiet?: boolean;
  small?: boolean;
  readOnly?: boolean;
  denied?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const ownerSessionId = ['child-story', scheme, quiet, small, readOnly, denied].join(':');
  const threadId = 'run-8f21';
  const key = threadStoreKey(ownerSessionId, threadId);
  useLayoutEffect(() => {
    if (denied) return;
    const store = sessionStoreFor(key);
    const before = store.state;
    store.setState((state) => ({
      ...state,
      entries: [
        { id: 'prompt', kind: 'user', text: 'Check why the pairing test fails.' },
        {
          id: 'check',
          kind: 'tool',
          name: 'read',
          toolCallId: 'read',
          args: { path: 'pairing.test.ts' },
          argSummary: 'pairing.test.ts',
          result: null,
          output: 'Expected revision 2',
          running: false,
          isError: false,
        },
        {
          id: 'answer',
          kind: 'assistant',
          text: 'The test expects revision 2. The pairing code now uses revision 3.',
          thinking: '',
          streaming: false,
        },
      ],
    }));
    return () => {
      store.setState(() => before);
      childDraftStore.clearOwner(ownerSessionId);
    };
  }, [key, ownerSessionId, denied]);
  const live: SessionLiveStatus = {
    ...status,
    authorization: denied ? 'denied' : readOnly ? 'read-only' : 'interactive',
  };
  const spec: ChildConversationSpec = {
    source: { kind: 'thread', threadId },
    identity: { name: 'Test reviewer', shortId: '#8f21' },
    ...(readOnly
      ? {
          readOnly: {
            reason: 'Viewing agent activity',
            action: { label: 'Reply in main conversation', onPress: () => {} },
          },
        }
      : {
          steer: {
            draftTarget: { kind: 'team-run', hostId: 'fixture', key: threadId },
            placeholder: 'Guide Test reviewer #8f21',
            send: async () => ({ status: 'unconfirmed', notice: 'Delivery could not be confirmed.' }),
          },
        }),
  };
  return (
    <PoNativeProvider>
      <View style={{ width: small ? 360 : 390, height: small ? 364 : 640 }}>
        <ChildConversationScreen
          foreground
          ownerSessionId={ownerSessionId}
          ownerLiveStatus={live}
          childSourceLiveStatus={live}
          spec={spec}
          quiet={quiet}
          slotProps={nativeSlotProps(ownerSessionId, {}, () => {}, undefined, {
            canInteract: !readOnly,
            ownerLiveStatus: live,
          })}
        />
      </View>
    </PoNativeProvider>
  );
}
export const ClassicLight = { render: () => <Target scheme="light" /> };
export const ClassicDark = { render: () => <Target scheme="dark" /> };
export const QuietSmallLight = { render: () => <Target scheme="light" small quiet /> };
export const QuietSmallDark = { render: () => <Target scheme="dark" small quiet /> };
export const ReadOnlyLight = { render: () => <Target scheme="light" readOnly /> };
export const ReadOnlyDark = { render: () => <Target scheme="dark" readOnly /> };
export const DeniedLight = { render: () => <Target scheme="light" denied /> };
export const DeniedDark = { render: () => <Target scheme="dark" denied /> };
