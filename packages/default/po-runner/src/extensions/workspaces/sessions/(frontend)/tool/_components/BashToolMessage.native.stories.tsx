import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, BashToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { RunnerRunView } from '../../../../../../types/webRunners';
import { runners } from '../../_lib/runnersStore.native';
import { BashToolMessage } from './BashToolMessage.native';

const SESSION_ID = 'bash-tool-native';

const run = (overrides: Partial<RunnerRunView> & Pick<RunnerRunView, 'id'>): RunnerRunView => ({
  name: overrides.id,
  pid: 4242,
  command: 'pnpm test',
  cwd: '/Users/po/workspace/po',
  interactive: false,
  backend: 'rmux',
  state: 'running',
  promoted: false,
  startedAt: '2025-01-14T09:12:00.000Z',
  logPath: `/tmp/po/runners/${overrides.id}.log`,
  ...overrides,
});

// The header's log and stop only appear for a run the runners channel has reported,
// so the story seeds the same store that channel writes into.
runners.update(SESSION_ID, () => ({
  runs: [
    run({
      id: 'run-1',
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: '2025-01-14T09:12:31.000Z' },
    }),
    run({ id: 'bg-2', name: 'vitest watch', promoted: true, command: 'pnpm vitest --watch' }),
  ],
  stopRequested: [],
}));

const ESC = '\u001b';
/* Kept short so every state fits one phone-height render. */
const TAIL = [
  '$ pnpm test',
  ` ${ESC}[32m✓${ESC}[0m src/lib/cn.test.ts (4 tests) 12ms`,
  `      Tests  ${ESC}[1;32m4 passed${ESC}[0m (4)`,
].join('\n');
/* What has streamed so far while the run is still going. */
const STREAMED = TAIL.split('\n').slice(0, 2).join('\n');

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'bash', sessionId: SESSION_ID, ...overrides }).props;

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
          <State caption="collapsed · the default">
            <BashToolMessage
              {...props({
                args: { command: 'pnpm test', timeout: 120 },
                result: { content: [], details: { id: 'run-1', tail: TAIL, exitCode: 0 } },
              })}
            />
          </State>
          <State caption="running" open>
            <BashToolMessage {...props({ args: { command: 'pnpm test' }, output: STREAMED, running: true })} />
          </State>
          <State caption="expanded · finished, with its log" open>
            <BashToolMessage
              {...props({
                args: { command: 'pnpm test', timeout: 120 },
                result: {
                  content: [],
                  details: {
                    id: 'run-1',
                    runner: 'run-1',
                    exitCode: 0,
                    lines: 4,
                    fileSize: 2048,
                    logPath: '/tmp/po/runners/run-1.log',
                    tail: TAIL,
                  },
                },
              })}
            />
          </State>
          <State caption="expanded · promoted to the background, Stop below its output" open>
            <BashToolMessage
              {...props({
                args: { command: 'pnpm vitest --watch', background: true, name: 'vitest watch' },
                result: { content: [], details: { id: 'bg-2', runner: 'vitest watch', promoted: true } },
              })}
            />
          </State>
          <State caption="failed" open>
            <BashToolMessage
              {...props({
                args: { command: 'pnpm build' },
                result: {
                  content: [{ type: 'text', text: 'error TS2345: argument of type string' }],
                  details: null,
                },
                output: 'error TS2345: argument of type string',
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
  title: 'Native/Runner/BashToolMessage',
  component: BashToolMessage,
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
