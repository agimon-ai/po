/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * const meta. Advanced's phone session is the shared SessionScreen in its cockpit look.
 * Render with -a packages/clients/po-native.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { SessionScreen, type TimelineEntry } from '@agimon-ai/po-native-dashboard';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

const noop = () => {};
/** 2026-10-18 09:41 local, so the times read the same on every render on this machine. */
const AT = new Date(2026, 9, 18, 9, 41).getTime();
const MINUTE = 60_000;

const ASK: TimelineEntry = {
  id: 'u1',
  role: 'user',
  text: 'Simplify the bridge service exports and check that everything still works.',
  timestamp: AT,
};
const say = (id: string, text: string, at: number): TimelineEntry => ({
  id,
  role: 'assistant',
  text,
  author: { name: 'Po', initials: 'PO' },
  timestamp: AT + at * MINUTE,
});
const call = (
  id: string,
  toolName: string,
  text: string,
  state: 'done' | 'failed' | 'running',
  at = 1,
): TimelineEntry => ({
  id,
  role: 'tool',
  toolName,
  text,
  timestamp: AT + at * MINUTE,
  activityGroupId: 'span-1',
  payload: { running: state === 'running', isError: state === 'failed' },
});

const SETTLED: TimelineEntry[] = [
  ASK,
  say('a1', 'Checking the bridge service first.', 1),
  call('t1', 'grep', 'rg "export" src/bridge', 'done'),
  call('t2', 'read', 'src/bridge/service.ts', 'done'),
  call('t3', 'bash', 'pnpm vitest run tests/bridge.test.ts\n12 passed', 'done', 2),
  say('a2', 'The bridge service exports are simpler.\n\nExisting behavior is unchanged. All checks passed.', 3),
  { id: 's1', role: 'settled', text: '', tools: 3, timestamp: AT + 3 * MINUTE },
];
const WORKING: TimelineEntry[] = [
  ASK,
  say('a1', 'Checking the bridge service first.', 1),
  call('t1', 'grep', 'rg "export" src/bridge', 'done'),
  call('t2', 'bash', 'pnpm vitest run tests/bridge.test.ts\n1 failed', 'failed'),
  call('t3', 'bash', 'pnpm vitest run tests/bridge.test.ts', 'running', 2),
];

/** A 390pt phone, so rows wrap the way they will on the phone. */
function PhoneFrame({ children, scheme }: { children: ReactNode; scheme: 'light' | 'dark' }) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 390, height: 844 }}>{children}</View>
    </PoNativeProvider>
  );
}

function Session({
  scheme,
  entries,
  running,
}: {
  scheme: 'light' | 'dark';
  entries: TimelineEntry[];
  running?: boolean;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <SessionScreen sessionId="s1" entries={entries} onSend={noop} composer={{ running, onAbort: noop }} />
    </PhoneFrame>
  );
}

const meta = {
  title: 'Templates/Advanced/Native session',
  component: SessionScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Session scheme="dark" entries={SETTLED} /> };
export const SettledLight = { render: () => <Session scheme="light" entries={SETTLED} /> };
export const SettledDark = { render: () => <Session scheme="dark" entries={SETTLED} /> };
export const WorkingLight = { render: () => <Session scheme="light" entries={WORKING} running /> };
export const WorkingDark = { render: () => <Session scheme="dark" entries={WORKING} running /> };
export const EmptyLight = { render: () => <Session scheme="light" entries={[]} /> };
export const EmptyDark = { render: () => <Session scheme="dark" entries={[]} /> };
