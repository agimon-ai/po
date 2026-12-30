import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The fixtures mirror the web story's, and the props come from the contracts
 * package's own testing fixture, so a change to the tool contract breaks this story.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore.native';
import { ExecToolCard } from './ExecToolCard.native';

const text = (value: string) => ({ type: 'text', text: value });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'exec', ...overrides }).props;

const CODE = `// Check that the sign-in form accepts a name
await browser.launch({ url: 'http://localhost:3000/login' });
await browser.fill({ label: 'Name', value: 'Po' });
await browser.click({ role: 'button', name: 'Sign in' });
return await browser.expect({ selector: '#welcome', assertion: 'toBeVisible' });`;

const SAVED = 'Saved as session:exec-7 (/tmp/po/sessions/s1/codemode/exec-7.ts)';

const calls = [
  { name: 'browser.launch', args: { url: 'http://localhost:3000/login' }, ok: true, ms: 1240 },
  { name: 'browser.fill', args: { label: 'Name', value: 'Po' }, ok: true, ms: 86 },
  { name: 'browser.click', args: { role: 'button', name: 'Sign in' }, ok: true, ms: 142 },
  {
    name: 'browser.expect',
    args: { selector: '#welcome', assertion: 'toBeVisible' },
    ok: false,
    ms: 5004,
    error: 'Timeout 5000ms exceeded waiting for #welcome',
  },
];

const DONE = props({
  args: { code: CODE },
  result: { content: [text('{"passed":true}'), text(SAVED)], details: { calls: calls.slice(0, 3) } },
});
const ONE_FAILED = props({
  args: { code: CODE },
  result: { content: [text('{"passed":false}'), text(SAVED)], details: { calls } },
});
const RUNNING = props({ args: { code: CODE }, running: true });
const FAILED = props({
  args: { code: CODE },
  isError: true,
  result: { content: [text('TimeoutError: Script exceeded 30000 ms.')], details: { calls: calls.slice(0, 2) } },
});

// A 1x1 PNG keeps the fixture small; the card scales it to its frame.
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const VISUALS = props({
  args: { code: CODE },
  result: {
    content: [text('{"passed":false}')],
    details: {
      calls: [
        {
          name: 'browser.screenshot',
          args: { fullPage: false },
          ok: true,
          ms: 318,
          result: { content: [text('Captured 320x180.'), { type: 'image', data: PIXEL, mimeType: 'image/png' }] },
        },
        {
          name: 'llm.text',
          args: { prompt: 'Summarize the check' },
          ok: true,
          ms: 1720,
          result: {
            content: [text('# Sign-in check\n\n- The form accepts a name.\n- The welcome banner never appears.')],
          },
        },
        {
          name: 'shell.run',
          args: { command: 'git status --short' },
          ok: true,
          ms: 64,
          result: { content: [text(' M src/login.tsx\n?? src/welcome.tsx')] },
        },
      ],
    },
  },
});

function Case({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.label}>{label}</Text>
      {children}
    </View>
  );
}

const meta = {
  title: 'Codemode/ExecToolCard (native)',
  component: ExecToolCard,
  tags: ['style-system', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Completed, the calls on the rail">
          <ExecToolCard {...DONE} />
        </Case>
        <Case label="Completed, one call failed">
          <ExecToolCard {...ONE_FAILED} />
        </Case>
        <Case label="Running">
          <ExecToolCard {...RUNNING} />
        </Case>
        <Case label="Script failed">
          <ExecToolCard {...FAILED} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};

export const Expanded = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <ExecToolCard {...ONE_FAILED} defaultExpanded />
      </ScrollView>
    </PoNativeProvider>
  ),
};

/** Pictures and documents from nested calls show with every row folded. */
export const NestedVisuals = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <ExecToolCard {...VISUALS} />
      </ScrollView>
    </PoNativeProvider>
  ),
};

// The background states read the dock's store, so these stories seed it under their own session.
const BACKGROUND_SESSION = 'exec-native-stories-background';
const MINUTE_MS = 60_000;
backgroundScripts.update(BACKGROUND_SESSION, () => ({
  scripts: [
    { id: 'bg-live', label: CODE, startedAt: new Date(Date.now() - 3 * MINUTE_MS).toISOString(), status: 'running' },
    {
      id: 'bg-reporting',
      label: CODE,
      startedAt: new Date(Date.now() - 9 * MINUTE_MS).toISOString(),
      status: 'reporting',
    },
  ],
  stopRequested: [],
}));

const background = (id: string) =>
  toolMessagePropsFixture({
    toolName: 'exec',
    sessionId: BACKGROUND_SESSION,
    args: { code: CODE },
    result: { content: [text(`Moved to the background as ${id}.`)], details: { id, calls: calls.slice(0, 2) } },
  }).props;

const failure = (kind: 'aborted' | 'timeout', message: string) =>
  props({
    args: { code: CODE },
    isError: true,
    result: {
      content: [text(message)],
      details: { calls: calls.slice(0, 2), failure: { kind, reason: message.split(':')[0] } },
    },
  });

const rejected = (operation: string, ran: boolean) =>
  props({
    args: { code: CODE },
    result: {
      content: [text('{"passed":true}')],
      details: { calls: calls.slice(0, 2), rejections: [{ operation, ran }] },
    },
  });

const screen = (node: ReactNode) => ({
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        {node}
      </ScrollView>
    </PoNativeProvider>
  ),
});

export const RunningStreaming = screen(
  <ExecToolCard
    {...props({ args: { code: CODE }, running: true, result: { content: [], details: { calls: calls.slice(0, 2) } } })}
  />,
);

/** Handed to the background and still running: the calls made before the handoff stay, Stop sits on the rail. */
export const DetachedLive = screen(<ExecToolCard {...background('bg-live')} />);

export const DetachedReporting = screen(<ExecToolCard {...background('bg-reporting')} />);

export const MovedToBackground = screen(<ExecToolCard {...background('bg-gone')} />);

export const SentForApproval = screen(
  <ExecToolCard
    {...props({
      args: { code: CODE },
      result: {
        content: [text('Waiting on approval.')],
        details: { calls: calls.slice(0, 1), approvals: [{ name: 'browser.fill' }] },
      },
    })}
  />,
);

export const Stopped = screen(<ExecToolCard {...failure('aborted', 'AbortError: Stopped by the person.')} />);

export const TimedOut = screen(<ExecToolCard {...failure('timeout', 'TimeoutError: Script exceeded 30000 ms.')} />);

export const WithRejection = screen(
  <>
    <ExecToolCard {...rejected('shell.run', false)} />
    <ExecToolCard {...rejected('browser.fill', true)} />
  </>,
);

const RECONCILED_SESSION = 'exec-reconciled-native-story';
const STORY_NOW = Date.now();
backgroundScripts.update(RECONCILED_SESSION, () => ({
  scripts: [
    {
      id: 'rec-live',
      label: '// Crawl the docs site',
      startedAt: new Date(STORY_NOW - 120_000).toISOString(),
      status: 'running',
      callsCount: 3,
      lastCall: 'logsink.search',
      inspectable: true,
    },
    {
      id: 'rec-legacy',
      label: '// Legacy background task',
      startedAt: new Date(STORY_NOW - 90_000).toISOString(),
      status: 'running',
    },
  ],
  recent: [
    {
      id: 'rec-done',
      label: '// Verify login flow',
      startedAt: new Date(STORY_NOW - 180_000).toISOString(),
      endedAt: new Date(STORY_NOW - 60_000).toISOString(),
      expiresAt: new Date(STORY_NOW + 540_000).toISOString(),
      outcome: 'completed',
      callsCount: 4,
      inspectable: true,
    },
    {
      id: 'rec-approval',
      label: '// Submit release request',
      startedAt: new Date(STORY_NOW - 180_000).toISOString(),
      endedAt: new Date(STORY_NOW - 60_000).toISOString(),
      expiresAt: new Date(STORY_NOW + 540_000).toISOString(),
      outcome: 'approval-pending',
      callsCount: 2,
      inspectable: true,
    },
  ],
  stopRequested: [],
}));

const reconciled = (id: string, canInteract = true) =>
  toolMessagePropsFixture({
    toolName: 'exec',
    sessionId: RECONCILED_SESSION,
    canInteract,
    args: { code: CODE },
    result: { content: [text(`Moved to the background as ${id}.`)], details: { id, calls: calls.slice(0, 2) } },
  }).props;

export const DetachedRunning = screen(<ExecToolCard {...reconciled('rec-live')} />);
export const DetachedLegacyLiveStoppable = screen(<ExecToolCard {...reconciled('rec-legacy')} />);
export const DetachedRetainedCompleted = screen(<ExecToolCard {...reconciled('rec-done')} />);
export const DetachedApprovalPending = screen(<ExecToolCard {...reconciled('rec-approval')} />);
export const DetachedExpired = screen(<ExecToolCard {...reconciled('rec-expired')} />);
export const DetachedViewOnly = screen(<ExecToolCard {...reconciled('rec-live', false)} />);

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  stack: { gap: theme.spacing(6), padding: theme.spacing(4) },
  case: { gap: theme.spacing(2) },
  label: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
}));

const RERUN_PATH = '/tmp/po/sessions/s1/codemode/exec-7.ts';
const rerunDetails = { script: { specifier: 'session:exec-7', path: RERUN_PATH } };
const runScriptProps = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'run_script', ...overrides }).props;

/** A failed exec names its saved file; opening the card shows the path to edit. */
export const SyntaxErrorWithRecovery = screen(
  <ExecToolCard
    {...props({
      args: { code: CODE },
      isError: true,
      result: {
        content: [
          text(
            `SyntaxError: [PARSE_ERROR] Expected a semicolon (line 3) Edit ${RERUN_PATH} with files.edit, then rerun it with run_script({ path: '${RERUN_PATH}' }).`,
          ),
          text(`Saved as session:exec-7 (${RERUN_PATH})`),
        ],
        details: { ...rerunDetails, failure: { kind: 'validation', reason: 'SyntaxError' } },
      },
    })}
    defaultExpanded
  />,
);

/** run_script reruns the edited file, folded and opened. */
export const RunScriptRerun = screen(
  <>
    <ExecToolCard
      {...runScriptProps({
        args: { path: RERUN_PATH },
        result: {
          content: [text('{"passed":true}'), text(`Saved as session:exec-7 (${RERUN_PATH})`)],
          details: rerunDetails,
        },
      })}
    />
    <ExecToolCard
      {...runScriptProps({
        args: { path: 'session:exec-7' },
        result: {
          content: [text('{"passed":true}'), text(`Saved as session:exec-7 (${RERUN_PATH})`)],
          details: rerunDetails,
        },
      })}
      defaultExpanded
    />
  </>,
);

const TRIMMED_RESULT = [
  '{',
  '  "passed": true,',
  '  "checks": [',
  '    { "step": 1, "selector": "#name", "status": "ok" },',
  '    { "step": 2, "selector": "button[type=submit]", "status": "ok" },',
  '[... 418 lines (26480 bytes) omitted ...]',
  '    { "step": 421, "selector": "#welcome", "status": "ok" }',
  '  ]',
  '}',
].join('\n');

const TRIMMED_LOG_PATH = '/tmp/po/sessions/s1/codemode/exec-7.log';
const TRIMMED_UNAVAILABLE = 'Full output not saved (subagent / read-only fork / host without log storage).';

/** A large return value trimmed head-to-tail with the full result saved to a log link. */
export const TrimmedResultSaved = screen(
  <ExecToolCard
    {...props({
      args: { code: CODE },
      result: {
        content: [text(TRIMMED_RESULT), text(SAVED), text(`Full result: ${TRIMMED_LOG_PATH}`)],
        details: {
          calls: calls.slice(0, 3),
          bodyUnits: TRIMMED_RESULT.length,
          originalBodyUnits: 26736,
          spill: 'saved',
          ...rerunDetails,
        },
      },
    })}
    defaultExpanded
  />,
);

/** A large return value trimmed head-to-tail when log storage is unavailable. */
export const TrimmedResultUnavailable = screen(
  <ExecToolCard
    {...props({
      args: { code: CODE },
      result: {
        content: [text(TRIMMED_RESULT), text(SAVED), text(TRIMMED_UNAVAILABLE)],
        details: {
          calls: calls.slice(0, 3),
          bodyUnits: TRIMMED_RESULT.length,
          originalBodyUnits: 26736,
          spill: 'unavailable',
          ...rerunDetails,
        },
      },
    })}
    defaultExpanded
  />,
);
