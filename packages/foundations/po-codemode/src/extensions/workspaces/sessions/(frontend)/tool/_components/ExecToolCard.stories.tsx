import { MessageItem, MessageItemBody, MessageItemHeader } from '@agimon-ai/po-web-components';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore';
import { ExecToolCard, type RenderNestedTool } from './ExecToolCard';

// Deterministic fixtures: no browser, MCP server or network is involved.
const SHOT =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACEUlEQVR42u3doQ2AMBBA0U7ECAzQUZgAje5IDYph8IhaHApV1V5e8ia49Lu7NC15BSaVjAAEDAgYEDAIGBAwIGBAwCBgQMCAgEHAgIABAQMCBgEDAgYEDAgYBAwIGOgOuD03MCkBg4ABAQMCBgEDAgYEDAgYBAwIGBAwCBgQMCBgQMAgYEDAwGgB7+WAX9ISMAJGwAhYwAJGwAJGwAgYASNgBCxgELCAETACRsACFjACFjACxjEDIGAQMCBgQMAgYFMAAQMCBgQMAgYiB3xeFcIQMAhYwCBgAYOABYyABQwCFjAIWMAgYAEjYAGDgAUMAhYwAnbMAAgYEDAIGBAwIGBAwCBgwCIHxF23EDAIWMAIWMACRsACBgELGAELWMAIWMAgYAGDgAWMgAUsYAQsYBCwYwZAwCBgQMCAgEHAgIABAQMCBgEDAgYEDAgYBAwIGBAwCBgQMDBywLlsfDwmBCxgELCAEbCABYyABQwCFjAIWMAIWMACRsACBgELGAELWMAIWMAgYAGDgAWMgAUsYAQsYBCwgEHAAkbAohUwAhYwCFjACFjAAkbAAgYBCxgELGAELGABI2ABg4AFDM3nZiBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMCBgQMAgYEDAgIBBwICAAQEDAgYBAwIGBAwIGAQMCBgQMAgYEDAgYEDAIGBAwICAgRf5nBc3VLxAcwAAAABJRU5ErkJggg==';

const text = (value: string) => ({ type: 'text', text: value });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'exec', ...overrides }).props;

const CODE = `// Check that the sign-in form accepts a name
await browser.launch({ url: 'http://localhost:3000/login' });
await browser.fill({ label: 'Name', value: 'Po' });
await browser.click({ role: 'button', name: 'Sign in' });
const check = JSON.parse(await browser.expect({ selector: '#welcome', assertion: 'toBeVisible' }));
return { passed: check.passed };`;

const SAVED = 'Saved as session:exec-7 (/tmp/po/sessions/s1/codemode/exec-7.ts)';

const calls = [
  { name: 'browser.launch', args: { url: 'http://localhost:3000/login' }, ok: true, ms: 1240 },
  { name: 'browser.fill', args: { label: 'Name', value: 'Po' }, ok: true, ms: 86 },
  { name: 'browser.click', args: { role: 'button', name: 'Sign in' }, ok: true, ms: 142 },
  {
    name: 'mcp.github.search_issues',
    tool: 'github_search_issues',
    args: { query: 'sign-in form is:open', limit: 3 },
    ok: true,
    ms: 612,
    result: { content: [text('3 open issues match: #412 Sign-in button misaligned, #398, #377')] },
  },
  {
    name: 'browser.expect',
    args: { selector: '#welcome', assertion: 'toBeVisible' },
    ok: false,
    ms: 5004,
    error: 'Timeout 5000ms exceeded waiting for #welcome',
  },
];

/** Stands in for another package's own card: the real one comes from that package. */
const renderTool: RenderNestedTool = ({ toolName, args }) => (
  <MessageItem tone="ok" expandable defaultExpanded>
    {() => (
      <>
        <MessageItemHeader title={toolName}>
          <span className="min-w-0 flex-1 truncate text-po-text">{JSON.stringify(args)}</span>
        </MessageItemHeader>
        <MessageItemBody>3 open issues match: #412 Sign-in button misaligned, #398, #377</MessageItemBody>
      </>
    )}
  </MessageItem>
);

const meta = { title: 'Codemode/ExecToolCard', component: ExecToolCard, tags: ['style-system'] };
export default meta;

const done = { content: [text('{"passed":true}'), text(SAVED)], details: { calls: calls.slice(0, 3) } };

export const Playground = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard {...props({ args: { code: CODE }, result: done })} />
      <ExecToolCard {...props({ args: { code: CODE }, running: true })} />
      <ExecToolCard
        {...props({
          args: { code: CODE },
          isError: true,
          result: { content: [text('TimeoutError: Script exceeded 30000 ms.')], details: { calls } },
        })}
      />
    </div>
  ),
};

export const Expanded = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard {...props({ args: { code: CODE }, result: done })} defaultExpanded />
    </div>
  ),
};

const withCalls = {
  args: { code: CODE },
  result: {
    content: [text('{"passed":false}'), { type: 'image', data: SHOT, mimeType: 'image/png' }, text(SAVED)],
    details: { calls },
  },
};

export const ExpandedWithCalls = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard {...props(withCalls)} renderTool={renderTool} defaultExpanded />
    </div>
  ),
};

/** The calls as a tree with the script folded, which is how a finished exec first appears. */
export const CallTree = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard {...props(withCalls)} renderTool={renderTool} />
    </div>
  ),
};

/** A phone timeline, rendered at a 390px viewport: rows put the call name on its own line above the args. */
export const Narrow = {
  render: () => (
    <div className="flex w-[390px] flex-col gap-4 bg-po-bg p-3">
      <ExecToolCard {...props(withCalls)} renderTool={renderTool} />
    </div>
  ),
};

export const ExpandedFailed = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard
        {...props({
          args: { code: CODE },
          isError: true,
          result: { content: [text('TimeoutError: Script exceeded 30000 ms.')], details: { calls: calls.slice(0, 2) } },
        })}
        defaultExpanded
      />
    </div>
  ),
};

const DIAGRAM = '```mermaid\nflowchart LR\n  Login --> Fill --> Submit --> Welcome\n```';
const REPORT = '# Sign-in check\n\n- The form accepts a name.\n- The welcome banner never appears.';

/** Nested calls that return pictures and documents: they show with every row folded. */
const visualCalls = [
  {
    name: 'browser.screenshot',
    args: { fullPage: false },
    ok: true,
    ms: 318,
    result: { content: [text('Captured 320x180.'), { type: 'image', data: SHOT, mimeType: 'image/png' }] },
  },
  {
    name: 'llm.text',
    args: { prompt: 'Draw the sign-in flow' },
    ok: true,
    ms: 2140,
    result: { content: [text(DIAGRAM)] },
  },
  {
    name: 'llm.text',
    args: { prompt: 'Summarize the check' },
    ok: true,
    ms: 1720,
    result: { content: [text(REPORT)] },
  },
  {
    name: 'shell.run',
    args: { command: 'git status --short' },
    ok: true,
    ms: 64,
    result: { content: [text(' M src/login.tsx\n?? src/welcome.tsx')] },
  },
  {
    name: 'mcp.figma.export',
    tool: 'figma_export',
    args: { node: 'Sign in' },
    ok: true,
    ms: 905,
    result: { content: [{ type: 'image', data: SHOT, mimeType: 'image/png' }] },
  },
];

export const NestedVisuals = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard
        {...props({
          args: { code: CODE },
          result: { content: [text('{"passed":false}')], details: { calls: visualCalls } },
        })}
        renderTool={renderTool}
      />
    </div>
  ),
};

// The background states read the dock's store, so these stories seed it under their own session.
const BACKGROUND_SESSION = 'exec-stories-background';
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

const frame = (node: ReactNode) => ({
  render: () => <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">{node}</div>,
});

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

/** A running script streams its finished calls before it returns. */
export const RunningStreaming = frame(
  <ExecToolCard
    {...props({ args: { code: CODE }, running: true, result: { content: [], details: { calls: calls.slice(0, 2) } } })}
  />,
);

/** Handed to the background and still running: the calls made before the handoff stay, Stop sits on the header. */
export const DetachedLive = frame(<ExecToolCard {...background('bg-live')} />);

export const DetachedReporting = frame(<ExecToolCard {...background('bg-reporting')} />);

/** Handed off, and the page no longer tracks it: the card says where it went, never its id. */
export const MovedToBackground = frame(<ExecToolCard {...background('bg-gone')} />);

export const SentForApproval = frame(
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

export const Stopped = frame(<ExecToolCard {...failure('aborted', 'AbortError: Stopped by the person.')} />);

export const TimedOut = frame(<ExecToolCard {...failure('timeout', 'TimeoutError: Script exceeded 30000 ms.')} />);

/** A call blocked before it ran, then one that ran and failed review. */
export const WithRejection = frame(
  <>
    <ExecToolCard {...rejected('shell.run', false)} />
    <ExecToolCard {...rejected('browser.fill', true)} />
  </>,
);

const RECONCILED_SESSION = 'exec-reconciled-story';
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

export const DetachedRunning = frame(<ExecToolCard {...reconciled('rec-live')} />);
export const DetachedLegacyLiveStoppable = frame(<ExecToolCard {...reconciled('rec-legacy')} />);
export const DetachedRetainedCompleted = frame(<ExecToolCard {...reconciled('rec-done')} />);
export const DetachedApprovalPending = frame(<ExecToolCard {...reconciled('rec-approval')} />);
export const DetachedExpired = frame(<ExecToolCard {...reconciled('rec-expired')} />);
export const DetachedViewOnly = frame(<ExecToolCard {...reconciled('rec-live', false)} />);

const RERUN_PATH = '/tmp/po/sessions/s1/codemode/exec-7.ts';
const rerunResult = (content: ReturnType<typeof text>[], isError = false) => ({
  content,
  details: {
    script: { specifier: 'session:exec-7', path: RERUN_PATH },
    ...(isError ? { failure: { kind: 'validation', reason: 'SyntaxError' } } : {}),
  },
});

/** A failed exec names its saved file and the run_script call that reruns it after an edit. */
export const SyntaxErrorWithRecovery = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard
        {...props({
          args: { code: CODE },
          isError: true,
          result: rerunResult(
            [
              text(
                `SyntaxError: [PARSE_ERROR] Expected a semicolon or an implicit semicolon after a statement, but found none (line 3) Edit ${RERUN_PATH} with files.edit, then rerun it with run_script({ path: '${RERUN_PATH}' }).`,
              ),
              text(`Saved as session:exec-7 (${RERUN_PATH})`),
            ],
            true,
          ),
        })}
        defaultExpanded
      />
    </div>
  ),
};

const runScriptProps = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'run_script', ...overrides }).props;

/** run_script reruns the edited file: the header names the file, and opening it shows where it lives. */
export const RunScriptRerun = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <ExecToolCard
        {...runScriptProps({
          args: { path: RERUN_PATH },
          result: rerunResult([text('{"passed":true}'), text(`Saved as session:exec-7 (${RERUN_PATH})`)]),
        })}
      />
      <ExecToolCard
        {...runScriptProps({
          args: { path: 'session:exec-7', args: { url: 'http://localhost:3000/login' } },
          result: rerunResult([text('{"passed":true}'), text(`Saved as session:exec-7 (${RERUN_PATH})`)]),
        })}
        defaultExpanded
      />
      <ExecToolCard {...runScriptProps({ args: { path: RERUN_PATH }, running: true })} />
    </div>
  ),
};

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
export const TrimmedResultSaved = frame(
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
          script: { specifier: 'session:exec-7', path: RERUN_PATH },
        },
      },
    })}
    defaultExpanded
  />,
);

/** A large return value trimmed head-to-tail when log storage is unavailable. */
export const TrimmedResultUnavailable = frame(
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
          script: { specifier: 'session:exec-7', path: RERUN_PATH },
        },
      },
    })}
    defaultExpanded
  />,
);
