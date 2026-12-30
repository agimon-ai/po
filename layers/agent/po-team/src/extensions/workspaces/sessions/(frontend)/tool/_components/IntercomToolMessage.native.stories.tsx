import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, IntercomToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { IntercomToolMessage } from './IntercomToolMessage.native';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'intercom', ...overrides }).props;

const resultOf = (text: string, details: unknown) => ({ content: [{ type: 'text', text }], details });

const DELIVERED = 'sent to reviewer';
const ANSWER = ['reviewer answered:', '', 'the launch dialog reads well; the model picker needs a default'].join('\n');
const MEMBERS = [
  'Active members:',
  '- main (this session)',
  '- reviewer: reviewing the launch dialog',
  '- tester: running the affected suites',
  '- writer: drafting the release notes',
  '- scout: mapping the cockpit routes',
  '- designer: checking the phone layouts',
  '- planner: splitting the next milestone',
  '- researcher: reading the provider changelog',
  '- auditor: checking the boundary rules',
  '- triager: sorting the new issues',
  '- porter: moving the edge build',
  '- archivist: pruning old transcripts',
  '- herald: posting the weekly summary',
].join('\n');
const MEMBERS_DETAILS = {
  members: [
    { name: 'main', role: 'main' },
    { name: 'reviewer', role: 'subagent', agent: 'po-reviewer', task: { subject: 'reviewing the launch dialog' } },
    { name: 'tester', role: 'subagent', agent: 'po-tester', inline: true },
  ],
};
const PENDING_DETAILS = { pending: [{ id: 'ask-7', from: 'main' }] };
/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (node as { querySelector?: (selector: string) => { click(): void } | null } | null)
    ?.querySelector?.('[role="button"]')
    ?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <View style={styles.state} {...(open ? { ref: openCard } : {})}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="members · structured rows">
            <IntercomToolMessage
              {...props({ args: { action: 'members' }, result: resultOf(MEMBERS, MEMBERS_DETAILS), output: MEMBERS })}
            />
          </State>
          <State caption="pending · structured rows">
            <IntercomToolMessage
              {...props({
                args: { action: 'pending' },
                result: resultOf('- ask-7: from main.', PENDING_DETAILS),
                output: '- ask-7: from main.',
              })}
            />
          </State>
          <State caption="send · delivered">
            <IntercomToolMessage
              {...props({
                args: { action: 'send', to: 'reviewer', message: 'the diff is ready for a look' },
                result: resultOf(DELIVERED, { delivered: true, to: 'reviewer', sender: 'main' }),
                output: DELIVERED,
              })}
            />
          </State>
          <State caption="ask · waiting">
            <IntercomToolMessage
              {...props({
                args: { action: 'ask', to: 'reviewer', message: 'does the launch dialog need a model default?' },
                running: true,
              })}
            />
          </State>
          <State caption="result · ask answered">
            <IntercomToolMessage
              {...props({
                args: { action: 'ask', to: 'reviewer', message: 'does the launch dialog need a model default?' },
                result: resultOf(ANSWER, {
                  reply: 'the model picker needs a default',
                  from: 'reviewer',
                  sender: 'main',
                }),
                output: ANSWER,
              })}
            />
          </State>
          <State caption="failed · no such member">
            <IntercomToolMessage
              {...props({
                args: { action: 'send', to: 'ghost', message: 'anyone there?' },
                result: resultOf('no member named ghost is active', null),
                output: 'no member named ghost is active',
                isError: true,
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Team/IntercomToolMessage',
  component: IntercomToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.bg },
  cards: { gap: theme.spacing(6), padding: theme.spacing(4) },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));
