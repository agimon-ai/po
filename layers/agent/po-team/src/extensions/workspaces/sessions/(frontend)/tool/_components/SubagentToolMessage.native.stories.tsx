import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, SubagentToolMessage.stories.tsx:
 * each `text` is what the headless `subagent` tool hands the model and each
 * `details` is what it attaches for this card.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { SubagentToolMessage } from './SubagentToolMessage.native';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'subagent', ...overrides }).props;

const resultOf = (text: string, details: unknown) => ({ content: [{ type: 'text', text }], details });

const RUN_ARGS = {
  action: 'run',
  requests: [
    { agent: 'reviewer', task: 'review the team stories' },
    { agent: 'tester', task: 'run the affected suites' },
    { agent: 'scout', task: 'map the cockpit routes' },
  ],
};
const RUN_DETAILS = {
  outcomes: [
    { agent: 'reviewer', task: 'review the team stories', childIndex: 0, runId: 'run-8f21' },
    { agent: 'tester', task: 'run the affected suites', childIndex: 1, runId: 'run-8f22' },
    { agent: 'scout', task: 'map the cockpit routes', childIndex: 2, error: 'no executable agent named scout' },
  ],
};
const RUN_TEXT = [
  'Started 2/3 subagents; 1 failed:',
  '- reviewer: run-8f21',
  '- tester: run-8f22',
  '- scout: failed: no executable agent named scout',
  '',
  'Completion will arrive asynchronously for started runs. Do not resubmit them; retry only corrected failed entries.',
].join('\n');

const STEER_TEXT = "Steer request 'steer-1' for 'run-8f21' is delivered: accepted";
const STEER_DETAILS = {
  runId: 'run-8f21',
  steer: { requestId: 'steer-1', index: 0, state: 'delivered', message: 'accepted' },
};

const RUNNING_TEXT = 'Starting 2 subagents...';
const LONG_ERROR_TEXT = Array.from(
  { length: 16 },
  (_, index) => `stack frame ${index + 1}: unable to spawn subagent`,
).join('\n');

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
          <State caption="collapsed · steer acknowledged">
            <SubagentToolMessage
              {...props({
                args: { action: 'steer', id: 'run-8f21', message: 'skip the layout pass, cover the empty states' },
                result: resultOf(STEER_TEXT, STEER_DETAILS),
                output: STEER_TEXT,
              })}
            />
          </State>
          <State caption="expanded result · run, two started, one failed">
            <SubagentToolMessage
              {...props({ args: RUN_ARGS, result: resultOf(RUN_TEXT, RUN_DETAILS), output: RUN_TEXT })}
            />
          </State>
          <State caption="run · still starting">
            <SubagentToolMessage
              {...props({
                args: { action: 'run', requests: RUN_ARGS.requests.slice(0, 2) },
                result: resultOf(RUNNING_TEXT, { action: 'run', partial: true }),
                output: RUNNING_TEXT,
                running: true,
              })}
            />
          </State>
          <State caption="failed · long error (expandable)">
            <SubagentToolMessage
              {...props({
                args: { action: 'stop', id: 'run-0000' },
                result: resultOf(LONG_ERROR_TEXT, LONG_ERROR_TEXT),
                output: LONG_ERROR_TEXT,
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
  title: 'Native/Team/SubagentToolMessage',
  component: SubagentToolMessage,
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
