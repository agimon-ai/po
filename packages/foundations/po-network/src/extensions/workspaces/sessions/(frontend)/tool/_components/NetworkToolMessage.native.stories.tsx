/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 */
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { PoNativeProvider, SectionLabel } from '@agimon-ai/po-native-components';
import { ScrollView, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { NetworkToolMessage } from './NetworkToolMessage.native';

const noop = () => undefined;

function toolProps(
  overrides: Pick<ToolMessageRenderProps, 'toolName' | 'args'> & {
    details: Record<string, unknown>;
    output?: string;
    running?: boolean;
    isError?: boolean;
  },
): ToolMessageRenderProps {
  const { details, ...rest } = overrides;
  return {
    sessionId: 'session-1',
    statuses: {},
    contextInventory: [],
    openTab: noop,
    openSession: noop,
    openSettings: noop,
    openTransientTab: noop,
    closeTransientTab: noop,
    fileTabFor: () => undefined,
    appendComposerDraft: noop,
    attachComposerContext: noop,
    attachComposerCapture: noop,
    contextActionsFor: () => [],
    sendSessionFrame: noop,
    renderThread: () => null,
    renderSlot: () => null,
    slotData: () => [],
    toolCallId: 'call-1',
    result: { content: [], details },
    output: '',
    running: false,
    isError: false,
    ...rest,
  };
}

const cases: readonly { label: string; props: ToolMessageRenderProps }[] = [
  {
    label: 'no group badge',
    props: toolProps({
      toolName: 'network.send',
      args: { to: 'session-2', text: 'Ready for review.' },
      details: { to: 'session-2', toName: 'Release notes' },
      output: 'Delivered to Release notes.',
    }),
  },
  {
    label: 'single group badge',
    props: toolProps({
      toolName: 'network.send',
      args: { to: 'session-2', text: 'Shipped the migration.' },
      details: { to: 'session-2', toName: 'Release notes', sharedGroups: ['eng'] },
      output: 'Delivered to Release notes.',
    }),
  },
  {
    label: 'long peer name + single group',
    props: toolProps({
      toolName: 'network.ask',
      args: { to: 'session-3', text: 'Can we freeze deploys?' },
      details: {
        to: 'session-3',
        toName: 'Checkout Payments Infrastructure Migration Coordinator',
        sharedGroups: ['payments'],
      },
      output: 'Waiting for reply.',
    }),
  },
  {
    label: 'long group name truncation',
    props: toolProps({
      toolName: 'network.reply',
      args: { to: 'session-4', text: 'Approved.' },
      details: {
        to: 'session-4',
        toName: 'Billing fix',
        sharedGroups: ['customer-onboarding-escalation-triage-team'],
      },
      output: 'Reply delivered.',
    }),
  },
  {
    label: 'multi-group badge (+N)',
    props: toolProps({
      toolName: 'network.send',
      args: { to: 'session-5', text: 'Updated the tokens.' },
      details: {
        to: 'session-5',
        toName: 'Design pass',
        sharedGroups: ['alpha', 'beta', 'gamma'],
      },
      output: 'Delivered to Design pass.',
    }),
  },
  {
    label: 'long peer + long multi-group (running)',
    props: toolProps({
      toolName: 'network.ask',
      args: { to: 'session-6', text: 'Checking rollback status.' },
      details: {
        to: 'session-6',
        toName: 'Production Incident Response Primary Coordinator',
        sharedGroups: ['platform-reliability-oncall', 'incident-response'],
      },
      output: 'Waiting for response...',
      running: true,
    }),
  },
  {
    label: 'long peer + multi-group (error)',
    props: toolProps({
      toolName: 'network.send',
      args: { to: 'session-7', text: 'Retry delivery.' },
      details: {
        to: 'session-7',
        toName: 'Core Runtime Verification Worker',
        sharedGroups: ['release-ops', 'infra'],
      },
      output: 'Session is dormant and cannot receive messages.',
      isError: true,
    }),
  },
];

function Showcase({ scheme = 'dark' }: { scheme?: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.frame}>
        {cases.map((item) => (
          <View key={item.label} style={styles.section}>
            <SectionLabel>{item.label}</SectionLabel>
            <NetworkToolMessage {...item.props} />
          </View>
        ))}
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Session/NetworkToolMessage (native)',
  tags: ['style-system', 'native', 'mockup'],
};

export default meta;

export const Playground = { render: () => <Showcase scheme="dark" /> };
export const PlaygroundLight = { render: () => <Showcase scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  frame: { padding: theme.spacing(3), gap: theme.spacing(3) },
  section: { gap: theme.spacing(1) },
}));
