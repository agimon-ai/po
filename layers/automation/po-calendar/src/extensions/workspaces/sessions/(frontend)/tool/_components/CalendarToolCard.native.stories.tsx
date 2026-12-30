import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { CalendarToolCard } from './CalendarToolCard.native';

// 22:00 UTC on 5 Nov 2026 is 9:00 am on Friday 6 Nov in Sydney.
const AT = Date.UTC(2026, 10, 5, 22, 0);
const event = {
  id: '83a326cf',
  title: 'Morning review',
  schedule: { kind: 'once', at: AT, tz: 'Australia/Sydney' },
  target: { kind: 'existingSession' },
  prompt: 'Summarise what changed overnight in po-studio and list anything that needs my decision today.',
  status: 'active',
  nextDueAt: AT,
};
const standup = {
  ...event,
  id: 'b1',
  title: 'Weekday stand-up notes',
  schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'Australia/Sydney' },
  target: { kind: 'newSession', cwd: '/Users/me/po-studio' },
  prompt: 'Draft my stand-up notes from yesterday’s commits and open pull requests.',
};
const inbox = {
  ...event,
  id: 'c1',
  title: 'Inbox check',
  schedule: { kind: 'interval', seconds: 900 },
  status: 'paused',
};

const card = (toolName: string, details: unknown, extra: Record<string, unknown> = {}) => (
  <CalendarToolCard
    {...toolMessagePropsFixture({
      toolName,
      result: { content: [], details },
      output: JSON.stringify(details),
      ...extra,
    }).props}
  />
);

const STATES: { caption: string; node: () => ReactNode }[] = [
  { caption: 'scheduled · one-off', node: () => card('calendar_schedule', event) },
  { caption: 'scheduled · cron', node: () => card('calendar_schedule', standup) },
  { caption: 'cancelled', node: () => card('calendar_cancel', { ...event, status: 'cancelled', nextDueAt: null }) },
  { caption: 'list', node: () => card('calendar_list', [event, standup, inbox]) },
  { caption: 'empty list', node: () => card('calendar_list', []) },
  {
    caption: 'history',
    node: () =>
      card('calendar_history', {
        occurrences: [
          { dueAt: AT, state: 'succeeded', summary: 'Notes drafted from 6 commits and 2 pull requests.' },
          { dueAt: AT - 86_400_000, state: 'failed', error: 'Could not reach GitHub. The next run is unchanged.' },
          { dueAt: AT - 2 * 86_400_000, state: 'blocked' },
        ],
      }),
  },
  {
    caption: 'running',
    node: () => card('calendar_schedule', null, { args: { title: 'Morning review' }, result: null, running: true }),
  },
  {
    caption: 'failed',
    node: () =>
      card('calendar_schedule', null, {
        args: { title: 'Morning review' },
        result: null,
        isError: true,
        output:
          'The timezone is not known yet. Ask the person for it, then pass schedule.tz as an IANA zone such as Australia/Sydney.',
      }),
  },
];

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme, only }: { scheme: 'dark' | 'light'; only?: string[] }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          {STATES.filter((state) => !only || only.includes(state.caption)).map((state) => (
            <View key={state.caption} style={styles.state}>
              <Text style={styles.caption}>{state.caption}</Text>
              {state.node()}
            </View>
          ))}
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Calendar/ToolCard',
  component: CalendarToolCard,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };
export const Event = {
  render: () => <Cards scheme="dark" only={['scheduled · one-off', 'scheduled · cron', 'cancelled']} />,
};
export const EventLight = {
  render: () => <Cards scheme="light" only={['scheduled · one-off', 'scheduled · cron', 'cancelled']} />,
};
export const Lists = { render: () => <Cards scheme="dark" only={['list', 'empty list', 'history']} /> };
export const ListsLight = { render: () => <Cards scheme="light" only={['list', 'empty list', 'history']} /> };
export const Outcomes = { render: () => <Cards scheme="dark" only={['running', 'failed']} /> };
export const OutcomesLight = { render: () => <Cards scheme="light" only={['running', 'failed']} /> };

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
