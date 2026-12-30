import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Dot,
  fontOf,
  PoNativeProvider,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { RunnerRunView } from '../../../../../types/webRunners';
import { runners } from '../_lib/runnersStore.native';
import { RunnerLogPanel } from './RunnerLogPanel.native';
import { RunnerShellPanel } from './RunnerShellPanel.native';
import { RunnersActivitySection, RunnersPanel } from './RunnersPanel.native';

const SESSION_ID = 'runners-panel-native';
const MINUTE_MS = 60_000;
const OUTPUT = [
  '~/workspace/po $ pnpm dev',
  '',
  '> vite',
  '',
  '  VITE v5.1.4  ready in 412 ms',
  '',
  '  ➜  Local:   http://localhost:5173/',
];

const run = (overrides: Partial<RunnerRunView> & Pick<RunnerRunView, 'id' | 'name'>): RunnerRunView => ({
  pid: 4242,
  command: 'pnpm test',
  cwd: '/Users/po/workspace/po',
  interactive: false,
  backend: 'rmux',
  state: 'running',
  promoted: true,
  startedAt: new Date(Date.now() - 4 * MINUTE_MS).toISOString(),
  logPath: `/tmp/po/runners/${overrides.id}.log`,
  ...overrides,
});

runners.update(SESSION_ID, () => ({
  runs: [
    run({
      id: 'r1',
      name: 'dev server',
      interactive: true,
      command: 'pnpm dev',
      startedAt: new Date(Date.now() - 12 * MINUTE_MS).toISOString(),
    }),
    run({ id: 'r2', name: 'vitest watch', command: 'pnpm vitest --watch' }),
  ],
  stopRequested: [],
}));

const SCREENS_ID = 'runner-screens-native';
const INSTALL_LOG = ['Scope: all 75 workspace projects', 'Already up to date', 'Done in 30ms using pnpm v12.11.2'];

runners.update(SCREENS_ID, () => ({
  runs: [
    run({ id: 's1', name: 'dev server', interactive: true, command: 'pnpm dev' }),
    run({
      id: 's2',
      name: 'pnpm-install',
      command: 'pnpm install',
      cwd: '/Users/po/workspace/po',
      state: 'completed',
      logPath: '/Users/po/workspace/po/.po/agent/po-runner/3b4f0bf4-7f39-434a-9d2f-b132435e3052/logs/mvdlvdrt-T0YQ.log',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() },
    }),
  ],
  sessionDirectory: '/Users/po/workspace/po',
  stopRequested: [],
}));

const ACTIVITY_ID = 'runners-activity-native';

runners.update(ACTIVITY_ID, () => ({
  runs: [
    run({
      id: 'a1',
      name: 'pnpm-build',
      command: 'pnpm build',
      startedAt: new Date(Date.now() - 28_000).toISOString(),
    }),
    run({ id: 'a2', name: 'storybook on a long branch name', command: 'pnpm storybook --port 6006 --no-open' }),
    run({ id: 'a3', name: 'vitest watch', command: 'pnpm vitest --watch' }),
    run({
      id: 'a4',
      name: 'api server',
      command: 'pnpm dev:api',
      state: 'completed',
      startedAt: new Date(Date.now() - 9 * MINUTE_MS).toISOString(),
      exit: { reason: 'failed', code: 1, signal: null, finishedAt: new Date(Date.now() - 2 * MINUTE_MS).toISOString() },
    }),
  ],
  stopRequested: ['a3'],
}));

/* One `pnpm dev` session holding every log and shell state, so they compare side by side. */
const STATES_ID = 'runner-states-native';
const finished = { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() } as const;

runners.update(STATES_ID, () => ({
  runs: [
    run({ id: 'live', name: 'dev server', interactive: true, command: 'pnpm dev' }),
    run({ id: 'done', name: 'pnpm-install', command: 'pnpm install', state: 'completed', exit: finished }),
    run({ id: 'offline', name: 'dev server', command: 'pnpm dev' }),
    run({ id: 'missing', name: 'pnpm-install', command: 'pnpm install', state: 'completed', exit: finished }),
    run({ id: 'stopping', name: 'dev server', interactive: true, command: 'pnpm dev' }),
    run({
      id: 'long',
      name: 'storybook on a long branch name',
      interactive: true,
      command: 'pnpm --filter @agimon-ai/po-web-dashboard storybook --port 6006 --no-open --ci',
    }),
  ],
  stopRequested: ['stopping'],
}));

const LIVE_LOG = [
  '> po@0.0.0 dev /Users/po/workspace/po',
  '> vite',
  '',
  '  VITE v5.1.4  ready in 412 ms',
  '',
  '  \u279c  Local:   http://localhost:5173/',
  '  \u279c  Network: use --host to expose',
  '12:04:11 [vite] hmr update /src/App.tsx',
  '12:04:19 [vite] hmr update /src/components/Header.tsx',
  '12:05:02 [vite] page reload src/main.tsx',
];

const LOGS: Record<string, readonly string[]> = {
  a1: ['', '\u2714  nx run @agimon-ai/po-author:build'],
  a3: ['RERUN  src/format.test.ts', 'Test Files  12 passed (12)'],
  a4: ['Error: listen EADDRINUSE: address already in use :::3001'],
  s2: INSTALL_LOG,
  live: LIVE_LOG,
  done: INSTALL_LOG,
  stopping: LIVE_LOG,
};
const FINISHED_LOGS = new Set(['s2', 'done', 'a4']);

// Each preview runs in an isolated document without the cockpit's workspace registry.
bindSessionApiWorkspace(() => 'story-workspace');
// No preview request reaches a live session; log reads answer from fixtures.
bindNativeApiTransport(async (input) => {
  const runId = /\/runners\/([^/]+)\/log/u.exec(input)?.[1];
  if (runId === 'missing') return Response.json({ error: 'The log file is gone.' }, { status: 404 });
  const lines = runId === undefined ? undefined : LOGS[runId];
  return lines === undefined
    ? Response.json({ error: 'No live session in this preview.' }, { status: 503 })
    : Response.json({
        runId,
        running: !FINISHED_LOGS.has(runId ?? ''),
        text: lines.join('\n'),
        lineCount: lines.length,
        totalLines: lines.length,
        fileSize: 512,
        completeBytes: 512,
        path: `/tmp/po/runners/${runId}.log`,
        exists: true,
      });
});

/** Stands in for the host's terminal, which the story renderer does not carry. */
function FakeTerminal() {
  return (
    <View style={styles.terminal}>
      {OUTPUT.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static fixture lines
        <Text key={index} style={styles.mono}>
          {line === '' ? ' ' : line}
        </Text>
      ))}
    </View>
  );
}

const props = { ...slotPropsFixture({ sessionId: SESSION_ID }).props, renderRunnerTerminal: () => <FakeTerminal /> };

const meta = {
  title: 'Native/Runner/RunnersPanel',
  component: RunnersPanel,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <RunnersPanel {...props} />
        </View>
        <View style={styles.phone}>
          <RunnerShellPanel {...props} runId="r1" />
        </View>
      </View>
    </PoNativeProvider>
  ),
};

/** The story renders through react-native-web, so the real Stop all button is a DOM node it can click. */
type StoryDocument = { querySelector(selector: string): { click(): void } | null };

function OpenStopAll() {
  useEffect(() => {
    (globalThis as { document?: StoryDocument }).document
      ?.querySelector('[data-testid="runners-panel-stop-all"]')
      ?.click();
  }, []);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <RunnersPanel {...props} />
        </View>
      </View>
    </PoNativeProvider>
  );
}

export const StopAllConfirm = { name: 'Stop All Confirm', render: () => <OpenStopAll /> };

const screenProps = {
  ...slotPropsFixture({ sessionId: SCREENS_ID }).props,
  renderRunnerTerminal: () => <FakeTerminal />,
};

export const ShellAndLog = {
  name: 'Shell and Log',
  render: () => (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <RunnerShellPanel {...screenProps} runId="s1" />
        </View>
        <View style={styles.phone}>
          <RunnerLogPanel {...screenProps} runId="s2" />
        </View>
      </View>
    </PoNativeProvider>
  ),
};

const activityProps = slotPropsFixture({ sessionId: ACTIVITY_ID }).props;

/** The phone's Activity card around the section, as the host draws it. */
function ActivityCard() {
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.card}>
          <Text style={styles.cardName}>Runners</Text>
          <View style={styles.cardBody}>
            <RunnersActivitySection {...activityProps} />
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

export const Activity = { render: () => <ActivityCard /> };

export const ActivityLight = {
  name: 'Activity Light',
  render: () => {
    UnistylesRuntime.setTheme('light');
    return <ActivityCard />;
  },
};

const statesProps = {
  ...slotPropsFixture({ sessionId: STATES_ID }).props,
  renderRunnerTerminal: () => <FakeTerminal />,
};

const LOG_STATES = [
  ['live multi-line log', 'live'],
  ['finished', 'done'],
  ['log offline', 'offline'],
  ['log missing', 'missing'],
  ['stop asked for', 'stopping'],
] as const;

const SHELL_STATES = [
  ['running', 'live'],
  ['stop asked for', 'stopping'],
  ['long command', 'long'],
  ['dropped shell', 'gone'],
] as const;

/* The theme is global to the runtime, so every export sets its own. */
function StatePhones({ scheme, panel }: { scheme: 'dark' | 'light'; panel: 'log' | 'shell' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const states = panel === 'log' ? LOG_STATES : SHELL_STATES;
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        {states.map(([caption, runId]) => (
          <View key={runId} style={styles.state}>
            <Text style={styles.caption}>{caption}</Text>
            <View style={styles.phone}>
              {panel === 'log' ? (
                <RunnerLogPanel {...statesProps} runId={runId} />
              ) : (
                <RunnerShellPanel {...statesProps} runId={runId} />
              )}
            </View>
          </View>
        ))}
      </View>
    </PoNativeProvider>
  );
}

/*
 * Log and shell states live here, not in their own files: the native story renderer
 * does not mount story files created after it first indexed the app.
 */
export const LogStates = { name: 'Log States', render: () => <StatePhones scheme="dark" panel="log" /> };
export const LogStatesLight = { name: 'Log States Light', render: () => <StatePhones scheme="light" panel="log" /> };
export const ShellStates = { name: 'Shell States', render: () => <StatePhones scheme="dark" panel="shell" /> };
export const ShellStatesLight = {
  name: 'Shell States Light',
  render: () => <StatePhones scheme="light" panel="shell" />,
};

function NativeActivityFailuresTarget({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.card}>
          <Text style={styles.cardName}>Runners</Text>
          <View style={styles.cardBody}>
            <View style={styles.targetRow}>
              <Dot tone="yellow" pulse />
              <View style={styles.targetFlex}>
                <Text style={styles.targetTitle} numberOfLines={1}>
                  Crawl the docs site
                </Text>
                <Text style={styles.targetSub} numberOfLines={1}>
                  2 calls · logsink.search
                </Text>
              </View>
              <ChevronRightIcon size={16} color="dim" />
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Stop
              </Button>
            </View>
            <View style={styles.targetDivider} />
            <View style={styles.targetDisclosure}>
              <ChevronDownIcon size={16} color="dim" />
              <Dot tone="red" size="xs" />
              <Text style={styles.targetTitle}>Failed runs</Text>
              <StatusBadge tone="error">2</StatusBadge>
            </View>
            {[
              { id: 'f1', name: 'api server', cmd: 'pnpm dev:api', badge: 'failed' },
              { id: 'f2', name: 'e2e suite', cmd: 'pnpm playwright test', badge: 'exit 2' },
            ].map((item) => (
              <View key={item.id} style={styles.targetRow}>
                <Dot tone="red" size="xs" />
                <View style={styles.targetFlex}>
                  <Text style={styles.targetTitle} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.targetSub} numberOfLines={1}>
                    {item.cmd}
                  </Text>
                </View>
                <StatusBadge tone="error">{item.badge}</StatusBadge>
                <Button
                  variant="ghost"
                  size="icon"
                  accessibilityLabel={`Dismiss ${item.name}`}
                  onPress={() => undefined}
                >
                  <CloseIcon size={16} color="dim" />
                </Button>
              </View>
            ))}
            <View style={styles.targetFooter}>
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Dismiss all 2
              </Button>
            </View>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

function NativeActivityUndoTarget({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.card}>
          <Text style={styles.cardName}>Runners</Text>
          <View style={styles.cardBody}>
            <View style={styles.targetRow}>
              <Dot tone="yellow" pulse />
              <View style={styles.targetFlex}>
                <Text style={styles.targetTitle} numberOfLines={1}>
                  Crawl the docs site
                </Text>
                <Text style={styles.targetSub} numberOfLines={1}>
                  2 calls · logsink.search
                </Text>
              </View>
              <ChevronRightIcon size={16} color="dim" />
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Stop
              </Button>
            </View>
            <View style={styles.targetUndo}>
              <Text style={styles.targetSub}>Dismissed 2 failed runs</Text>
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Undo
              </Button>
            </View>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

function NativePanelTarget({ scheme, expandedRecent }: { scheme: 'dark' | 'light'; expandedRecent: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <View style={styles.targetHeader}>
            <Text style={styles.targetHeaderTitle}>Runners</Text>
            <StatusBadge tone="running">1 running</StatusBadge>
            <View style={styles.targetFlex} />
            <Button variant="outline" size="sm" onPress={() => undefined}>
              Stop all
            </Button>
          </View>
          <View style={styles.targetSection}>
            <Text style={styles.targetSectionLabel}>BACKGROUND SCRIPTS</Text>
            <View style={styles.targetRow}>
              <Dot tone="yellow" pulse />
              <View style={styles.targetFlex}>
                <Text style={styles.targetTitle} numberOfLines={1}>
                  Crawl the docs site
                </Text>
                <Text style={styles.targetSub} numberOfLines={1}>
                  2 calls · logsink.search
                </Text>
              </View>
              <ChevronRightIcon size={16} color="dim" />
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Stop
              </Button>
            </View>
            <View style={styles.targetDisclosure}>
              {expandedRecent ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
              <Text style={styles.targetSub}>Recent scripts (2)</Text>
            </View>
            {expandedRecent ? (
              <>
                <View style={styles.targetRow}>
                  <Dot tone="green" size="xs" />
                  <View style={styles.targetFlex}>
                    <Text style={styles.targetTitle} numberOfLines={1}>
                      Verify login flow
                    </Text>
                    <Text style={styles.targetSub} numberOfLines={1}>
                      Completed · 4 calls · 2m ago
                    </Text>
                  </View>
                  <ChevronRightIcon size={16} color="dim" />
                </View>
                <View style={styles.targetRow}>
                  <Dot tone="red" size="xs" />
                  <View style={styles.targetFlex}>
                    <Text style={styles.targetTitle} numberOfLines={1}>
                      Check API schema
                    </Text>
                    <Text style={styles.targetSub} numberOfLines={1}>
                      Failed · 3 calls · 5m ago
                    </Text>
                  </View>
                  <ChevronRightIcon size={16} color="dim" />
                </View>
              </>
            ) : null}
          </View>
          <View style={styles.targetSection}>
            <Text style={styles.targetSectionLabel}>RUNNING</Text>
            <View style={styles.targetRow}>
              <Dot tone="yellow" pulse />
              <View style={styles.targetFlex}>
                <Text style={styles.targetTitle}>dev server</Text>
                <Text style={styles.targetSub}>pnpm dev · 12m</Text>
              </View>
              <Button variant="ghost" size="sm" onPress={() => undefined}>
                Stop
              </Button>
            </View>
            <View style={styles.targetDisclosure}>
              <ChevronDownIcon size={16} color="dim" />
              <Dot tone="red" size="xs" />
              <Text style={styles.targetTitle}>Failed</Text>
              <StatusBadge tone="error">2</StatusBadge>
            </View>
            <View style={styles.targetRow}>
              <Dot tone="red" size="xs" />
              <View style={styles.targetFlex}>
                <Text style={styles.targetTitle}>pnpm-build</Text>
                <Text style={styles.targetSub}>pnpm build · exit 1</Text>
              </View>
              <Button variant="ghost" size="icon" accessibilityLabel="Dismiss pnpm-build" onPress={() => undefined}>
                <CloseIcon size={16} color="dim" />
              </Button>
            </View>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

export const ActivityFailuresTarget = {
  name: 'Activity Failures Target',
  render: () => <NativeActivityFailuresTarget scheme="dark" />,
};
export const ActivityFailuresTargetLight = {
  name: 'Activity Failures Target Light',
  render: () => <NativeActivityFailuresTarget scheme="light" />,
};
export const ActivityPostDismissUndoTarget = {
  name: 'Activity Post-Dismiss Undo Target',
  render: () => <NativeActivityUndoTarget scheme="dark" />,
};
export const ActivityPostDismissUndoTargetLight = {
  name: 'Activity Post-Dismiss Undo Target Light',
  render: () => <NativeActivityUndoTarget scheme="light" />,
};
export const PanelFailedGroupTarget = {
  name: 'Panel Failed Group Target',
  render: () => <NativePanelTarget scheme="dark" expandedRecent={false} />,
};
export const PanelFailedGroupTargetLight = {
  name: 'Panel Failed Group Target Light',
  render: () => <NativePanelTarget scheme="light" expandedRecent={false} />,
};
export const PanelWithExpandedRecentScriptsTarget = {
  name: 'Panel With Expanded Recent Scripts Target',
  render: () => <NativePanelTarget scheme="dark" expandedRecent />,
};
export const PanelWithExpandedRecentScriptsTargetLight = {
  name: 'Panel With Expanded Recent Scripts Target Light',
  render: () => <NativePanelTarget scheme="light" expandedRecent />,
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
  sheet: { flexDirection: 'row', gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  phone: {
    width: 390,
    height: 720,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: 'hidden',
  },
  card: {
    width: 390,
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  cardName: {
    paddingLeft: 20 + theme.spacing(3),
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  cardBody: { gap: theme.spacing(1.5), paddingLeft: 20 + theme.spacing(3) },
  terminal: {
    flex: 1,
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  mono: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  targetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  targetHeaderTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  targetSection: {
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    gap: theme.spacing(1.5),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  targetSectionLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
  },
  targetRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  targetFlex: { flex: 1, minWidth: 0 },
  targetTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  targetSub: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
  targetDisclosure: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  targetDivider: {
    height: 1,
    backgroundColor: theme.colors['border-soft'],
  },
  targetFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  targetUndo: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
}));

const MIXED_ID = 'runner-queue-preview';
const QUEUE_ID = 'runner-queue-only';
const queuedSequences = ['Build documentation', 'Run integration tests'].map((name) => ({
  id: name,
  name,
  queuedAt: '2026-01-01T00:00:00.000Z',
  stageIndex: 0,
}));
runners.update(QUEUE_ID, () => ({ runs: [], queuedSequences, stopRequested: [] }));
runners.update(MIXED_ID, () => ({
  runs: [run({ id: 'dev', name: 'dev server', command: 'pnpm dev' })],
  queuedSequences,
  stopRequested: [],
}));

export const QueuedActivity = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={[styles.sheet, { flexDirection: 'column' }]}>
          {[false, true].map((mixed) => (
            <View key={String(mixed)} style={styles.card}>
              <Text style={styles.cardName}>Runners</Text>
              <View style={styles.cardBody}>
                <RunnersActivitySection {...slotPropsFixture({ sessionId: mixed ? MIXED_ID : QUEUE_ID }).props} />
              </View>
            </View>
          ))}
        </View>
      </PoNativeProvider>
    );
  },
};
