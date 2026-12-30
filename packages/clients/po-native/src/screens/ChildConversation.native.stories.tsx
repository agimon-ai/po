import { type ChildConversationSpec, type SessionLiveStatus } from '@agimon-ai/po-core/native';
import type { TabHeader } from '@agimon-ai/po-core/web';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import { bundledNativeTemplate, sessionStoreFor, threadStoreKey } from '@agimon-ai/po-web-dashboard/core';
import { useLayoutEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ChildConversationChrome } from '../app/ChildConversationChrome';
import '../app/nativeTemplate';
import { TabHeaderContext } from '../components/tabHeader';
import { PhoneFrame } from './designFrame';

export const meta = {
  title: 'Native/Design/ChildConversation',
  component: ChildConversationChrome,
  tags: ['style-system', 'native', 'mockup'],
};
export { meta as default };
const live: SessionLiveStatus = {
  authorization: 'interactive',
  authGeneration: 'fixture',
  connection: 'connected',
  freshness: 'live',
};
function Conversation({
  scheme,
  advanced = false,
  small = false,
}: {
  scheme: 'light' | 'dark';
  advanced?: boolean;
  small?: boolean;
}) {
  const [header, setHeader] = useState<TabHeader>({});
  const [stopped, setStopped] = useState(false);
  const template = advanced ? 'po-template-advanced' : 'po-template-elegant';
  const Screen = bundledNativeTemplate(template)?.screens.childConversation;
  const owner = [template, scheme, small].join(':');
  const threadId = 'run-8f21';
  const key = threadStoreKey(owner, threadId);
  useLayoutEffect(() => {
    const store = sessionStoreFor(key);
    const before = store.state;
    store.setState((state) => ({
      ...state,
      entries: [
        { id: 'p', kind: 'user', text: 'Check why the pairing test fails.' },
        {
          id: 't',
          kind: 'tool',
          name: 'read',
          toolCallId: 'read',
          args: { path: 'pairing.test.ts' },
          argSummary: 'pairing.test.ts',
          output: 'Expected revision 2',
          result: null,
          running: false,
          isError: false,
        },
        {
          id: 'a',
          kind: 'assistant',
          text: 'The fixture expects revision 2. Pairing now uses revision 3.',
          thinking: '',
          streaming: false,
        },
      ],
    }));
    return () => store.setState(() => before);
  }, [key]);
  if (!Screen) throw new Error('Missing bundled child screen: ' + template);
  const spec: ChildConversationSpec = {
    source: { kind: 'thread', threadId },
    identity: { name: small ? 'Pairing and device compatibility reviewer' : 'Test reviewer', shortId: '#8f21' },
    status: { tone: stopped ? 'neutral' : 'running', label: stopped ? 'Stopped' : 'Running' },
    details: <Text style={styles.title}>Task: Check pairing · Run #8f21</Text>,
    menu: stopped
      ? []
      : [
          {
            id: 'stop',
            label: 'Stop',
            tone: 'danger',
            confirm: {
              title: 'Stop this run?',
              description: 'This stops Test reviewer #8f21 only.',
              confirmLabel: 'Stop run',
            },
            onPress: () => setStopped(true),
          },
        ],
    ...(stopped
      ? { readOnly: { reason: 'This run has stopped.' } }
      : {
          steer: {
            draftTarget: { kind: 'team-run', hostId: 'fixture', key: owner },
            placeholder: 'Guide Test reviewer #8f21',
            send: async () => ({ status: 'delivered' }),
          },
        }),
  };
  return (
    <PhoneFrame scheme={scheme} width={small ? 360 : 390} height={small ? 440 : 844} fontScale={small ? 1.3 : 1}>
      <View style={styles.screen}>
        <View style={styles.header}>
          <Text style={styles.title}>Review · {header.subtitle}</Text>
          {header.action}
        </View>
        <TabHeaderContext.Provider value={setHeader}>
          <ChildConversationChrome spec={spec} authorized={() => true} canControl={() => true}>
            <Screen
              foreground
              ownerSessionId={owner}
              ownerLiveStatus={live}
              childSourceLiveStatus={live}
              spec={spec}
              slotProps={nativeSlotProps(owner, {}, () => {}, undefined, { canInteract: true, ownerLiveStatus: live })}
            />
          </ChildConversationChrome>
        </TabHeaderContext.Provider>
      </View>
    </PhoneFrame>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(4),
    minHeight: 44,
  },
  title: { color: theme.colors.hi },
}));
export const ElegantLight = { render: () => <Conversation scheme="light" /> };
export const ElegantDark = { render: () => <Conversation scheme="dark" /> };
export const AdvancedLight = { render: () => <Conversation scheme="light" advanced /> };
export const AdvancedDark = { render: () => <Conversation scheme="dark" advanced /> };
export const ElegantSmallLargeType = { render: () => <Conversation scheme="light" small /> };
export const AdvancedSmallLargeType = { render: () => <Conversation scheme="dark" small advanced /> };
export const ElegantSmallLargeTypeDark = { render: () => <Conversation scheme="dark" small /> };
export const AdvancedSmallLargeTypeLight = { render: () => <Conversation scheme="light" small advanced /> };
