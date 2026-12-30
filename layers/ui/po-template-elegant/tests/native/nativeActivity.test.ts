import type { TimelineEntry } from '@agimon-ai/po-native-dashboard';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import {
  ActivityRow,
  HoistedActivitySheet,
} from '../../src/extensions/(frontend)/template/_components/ElegantSession.native';
import {
  activityCount,
  activityRunGap,
  createActivityGrouper,
  nativeFold,
  type NativeActivitySelection,
  outputIndex,
  resolveNativeActivitySelection,
  runOutputs,
  turnEnding,
  turnRunsTool,
} from '../../src/extensions/(frontend)/template/_lib/nativeActivity.native';

// The phone's runtime modules, drawn as tagged markup so a row's structure, spinner and touch height can be read.
const { host } = await vi.hoisted(async () => {
  const { createElement: h } = await import('react');
  const flat = (style: unknown): Record<string, unknown> =>
    Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : ((style as Record<string, unknown>) ?? {});
  return {
    host:
      (name: string) =>
      ({ children, style, accessibilityLabel, label, title, color, tone }: Record<string, unknown>) =>
        h(
          'i',
          {
            'data-c': name,
            'data-label': accessibilityLabel ?? label ?? (typeof title === 'string' ? title : undefined),
            'data-min': flat(style).minHeight,
            'data-color': color ?? tone,
          },
          children as ReactNode,
        ),
  };
});
const controls = vi.hoisted(() => ({
  button: vi.fn(host('Button')),
  content: vi.fn(host('SheetContent')),
}));
const sheetProps = vi.hoisted(() => ({ emptyAction: undefined as undefined | (() => void) }));
const runState = vi.hoisted(() => ({
  run: undefined as
    | undefined
    | { groupCursor: string | null; omittedCalls: number; loading: boolean; error: string | null },
  requested: [] as string[],
}));
vi.mock('react-native', () => ({
  Text: host('Text'),
  View: host('View'),
  Pressable: host('Pressable'),
  ScrollView: host('ScrollView'),
}));
vi.mock('react-native-unistyles', () => {
  const theme: unknown = new Proxy(
    {},
    { get: (_, key) => (key === 'spacing' ? (n: number) => n * 4 : new Proxy({}, { get: () => 'x' })) },
  );
  return { StyleSheet: { create: (make: (t: unknown) => unknown) => make(theme), hairlineWidth: 1 } };
});
vi.mock('@agimon-ai/po-native-components', () => {
  const names = ['AlertIcon', 'CheckIcon', 'ChevronDownIcon', 'ChevronRightIcon', 'Dot', 'EditIcon'];
  names.push('FileIcon', 'FolderIcon', 'GlobeIcon', 'LinkText', 'LoadingState', 'SearchIcon', 'SegmentedControl');
  names.push('SheetBody', 'SheetHeader', 'SheetTitle', 'SparklesIcon', 'Spinner', 'TerminalIcon');
  names.push('WorkflowIcon', 'WrenchIcon', 'HelpIcon');
  return {
    ...Object.fromEntries(names.map((name) => [name, host(name)])),
    Button: controls.button,
    SheetContent: controls.content,
    fontOf: (font: unknown) => font,
    Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
    EmptyState: (props: Record<string, unknown>) => {
      sheetProps.emptyAction = (props.action as { onAction: () => void }).onAction;
      return host('EmptyState')(props);
    },
  };
});
vi.mock('@agimon-ai/po-native-dashboard', () => ({
  SessionScreen: () => null,
  useActivityRun: (_session: string, groupId: string | undefined) => (groupId ? runState.run : undefined),
  requestActivityRun: (_session: string, cursor: string) => {
    runState.requested.push(cursor);
    return true;
  },
}));
vi.mock('../../src/extensions/(frontend)/template/_components/ResponseOutputs.native', () => ({
  ResponseOutputs: () => null,
}));

const tool = (id: string, state: { running?: boolean; isError?: boolean } = {}): TimelineEntry => ({
  id,
  role: 'tool',
  text: id,
  payload: state,
});
const shape = (rows: TimelineEntry[]) =>
  rows.map((row) =>
    row.role === 'tools'
      ? `run(${(row.calls ?? []).map((call) => call.id).join(',')})${(row.payload as { ended?: string }).ended ? '!' : ''}`
      : row.id,
  );

it('splits a run around a retained question without a duplicate compact summary', () => {
  const question = { ...tool('q'), toolName: 'exec' };
  const entries = [tool('a'), question, tool('b')];
  const group = createActivityGrouper((entry) => (entry === question ? ['Question'] : []));
  const pending = group(entries, { retained: new Set(['q']) });
  expect(shape(pending)).toEqual(['run(a)', 'q', 'run(b)']);
  expect(pending[1]).toBe(question);
  expect(shape(group(entries))).toEqual(['run(a,q,b)', 'run(q)']);
});

it('folds calls under their message, ends only a request whose last call failed, and keeps unchanged runs', () => {
  const group = createActivityGrouper();
  const entries: TimelineEntry[] = [
    { id: 'u1', role: 'user', text: 'Check it' },
    { id: 'a1', role: 'assistant', text: 'Checking.' },
    tool('t1'),
    { id: 'n1', role: 'notice', text: 'Compacted.', tone: 'info' },
    tool('t2', { isError: true }),
    { id: 'empty', role: 'assistant', text: '  ' },
    { id: 'n2', role: 'notice', text: 'Provider down', tone: 'error' },
    { id: 's1', role: 'settled', text: '' },
    { id: 'u2', role: 'user', text: 'Again' },
    tool('t3', { isError: true }),
    tool('t4', { running: true }),
  ];
  const first = group(entries);
  expect(shape(first)).toEqual(['u1', 'a1', 'run(t1,n1,t2)!', 'n2', 'u2', 'run(t3,t4)']);

  // A later run in the same request answers the failure, so the earlier run no longer ends the turn.
  const answered = group([...entries.slice(0, 8), { id: 'a2', role: 'assistant', text: 'Retrying.' }, tool('t5')]);
  expect(shape(answered)).toEqual(['u1', 'a1', 'run(t1,n1,t2)', 'n2', 'a2', 'run(t5)']);

  // Unchanged calls and ending keep the row object, so its memoised cell does not redraw.
  const again = group([...entries.slice(0, 8), { id: 'a2', role: 'assistant', text: 'Retrying.' }, tool('t5')]);
  expect(again[2]).toBe(answered[2]);
});

it('sees a running call only in the latest request', () => {
  const ask: TimelineEntry = { id: 'u2', role: 'user', text: 'Again' };
  expect(
    turnRunsTool([ask, tool('t1', { running: true }), { id: 'a1', role: 'assistant', text: 'Still on it.' }]),
  ).toBe(true);
  expect(turnRunsTool([ask, tool('t1')])).toBe(false);
  // A call the last request left running does not speak for the new one.
  expect(turnRunsTool([tool('t0', { running: true }), ask])).toBe(false);
  // A steer the agent has not read yet belongs to the running request, so the call still counts.
  expect(turnRunsTool([ask, tool('t1', { running: true }), { ...ask, id: 'steer:s1', pending: true }])).toBe(true);
});

it('merges transport spans, keeps response boundaries, and ends only the settled final failure', () => {
  const a = { ...tool('first'), activityGroupId: 'fragment' };
  const b = { ...tool('second', { isError: true }), activityGroupId: 'continuation' };
  const c = { ...tool('summary'), activityGroupId: 'continuation', toolName: 'intercom' };
  const d = { ...tool('last', { isError: true }), activityGroupId: 'fragment', toolName: 'intercom' };
  const group = createActivityGrouper((call) => (call.toolName === 'intercom' ? ['Sent message'] : []));
  const entries = [a, b, c, d];
  const scopes = [
    { id: 'turn:a', settled: true, entries: [a, b, c] },
    { id: 'turn:b', settled: true, entries: [d] },
  ];
  expect(shape(group(entries, { responses: scopes }))).toEqual(['run(first,second)', 'run(summary)', 'run(last)!']);
  expect(shape(group(entries, { responses: scopes, streaming: true }))).toEqual([
    'run(first,second)',
    'run(summary)',
    'run(last)',
  ]);
  expect(shape(group(entries, { responses: [scopes[0]!, { ...scopes[1]!, settled: false }] }))).toEqual([
    'run(first,second)',
    'run(summary)',
    'run(last)',
  ]);
  expect(
    shape(
      group([a, d], {
        responses: [
          { id: 'turn:a', settled: true, entries: [a] },
          { id: 'turn:b', settled: true, entries: [d] },
        ],
      }),
    ),
  ).toEqual(['run(first)', 'run(last)!']);
  const sameSpan = { ...b, activityGroupId: 'fragment' };
  const separate = group([a, sameSpan], {
    responses: [
      { id: 'turn:a', settled: true, entries: [a] },
      { id: 'turn:b', settled: true, entries: [sameSpan] },
    ],
  });
  expect(separate).toHaveLength(2);
  expect(new Set(separate.map((row) => row.id)).size).toBe(2);
});

it('moves a busy strip below its exec summaries and suppresses the duplicate Working line', () => {
  const exec = { ...tool('exec', { isError: true }), toolName: 'exec' };
  const activity = () => ['Sent message'];
  const group = createActivityGrouper(activity);
  const streaming = { streaming: true };
  const busy = group([exec], streaming);
  expect(busy.map((row) => row.id)).toEqual(['summary:exec', 'activity:exec']);
  expect(busy[1]?.payload).toEqual({ busy: true, ended: undefined });
  expect(turnRunsTool([exec], streaming, activity)).toBe(true);
  expect(turnRunsTool([{ ...exec, toolName: 'intercom' }], streaming, activity)).toBe(false);
  expect(turnRunsTool([exec, { id: 'a', role: 'assistant', text: 'Retrying.' }], streaming)).toBe(false);
  const settled = group([exec]);
  expect(settled.map((row) => row.id)).toEqual(['activity:exec', 'summary:exec']);
  expect(settled[0]?.payload).toEqual({ busy: false, ended: 'interrupted' });
});

it('folds notice-only activity without a zero-tool label', () => {
  const notice: TimelineEntry = { id: 'notice', role: 'notice', tone: 'info', text: 'Compacted.' };
  expect(createActivityGrouper()([notice])[0]?.calls).toEqual([notice]);
  expect(activityCount(0)).toBe('Activity');
});
it("collects a run's pictures but not the text its script printed, as the web gallery does", () => {
  const image = (data: string) => ({ type: 'image', mimeType: 'image/png', data });
  const outputs = runOutputs([
    {
      id: 'x1',
      role: 'tool',
      toolName: 'exec',
      text: '',
      payload: {
        toolCallId: 'x1',
        result: {
          content: [
            { type: 'text', text: '## Report' },
            { type: 'text', text: 'Saved as session:exec-1 (/tmp/exec-1.ts)' },
          ],
          details: {
            calls: [
              { name: 'browser.screenshot', ok: true, result: { content: [image('a')] } },
              { name: 'design.componentVisual', ok: true, result: { content: [image('v')] } },
              { name: 'broken', ok: false, result: { content: [{ type: 'text', text: '# not a document' }] } },
              {
                name: 'config.read',
                ok: true,
                result: { content: [{ type: 'text', text: '## run-1\n{"version": 1}' }] },
              },
            ],
          },
        },
      },
    },
    // Not yet read, the wrong kind, still running, or another tool's picture.
    tool('ref', {}),
    {
      id: 'b1',
      role: 'tool',
      toolName: 'bash',
      text: '',
      payload: { result: { content: [{ type: 'image', ref: {} }, image('b')] } },
    },
    {
      id: 'r1',
      role: 'tool',
      toolName: 'read',
      text: '',
      payload: { running: true, result: { content: [image('c')] } },
    },
    {
      id: 's1',
      role: 'tool',
      toolName: 'read',
      text: '',
      payload: { result: { content: [{ type: 'image', mimeType: 'image/svg+xml', data: 'd' }] } },
    },
  ]);
  expect(outputs.map((output) => [output.title, output.image.data])).toEqual([
    // Raw tool names read as short labels; the gallery counts the pictures itself.
    ['Bash', 'b'],
    ['Component visual', 'v'],
    ['Screenshot', 'a'],
  ]);
  const selectedId = outputs[1]?.id;
  expect(outputs[outputIndex(outputs, selectedId)]?.title).toBe('Component visual');
  const hydrated = [{ id: 'new', title: 'Newest', image: { data: 'n', mimeType: 'image/png' } }, ...outputs];
  expect(outputIndex(hydrated, selectedId)).toBe(2);
  expect(hydrated[outputIndex(hydrated, selectedId)]?.title).toBe('Component visual');
});

it('surfaces a call with summaries beside its neighbours, keeps an exec counted in its run, and keeps unchanged rows', () => {
  const lines: Record<string, string[]> = { send: ['→ scout "Look"'], x1: ['Remembered "a"', 'Moved b'] };
  const named = (id: string, toolName: string): TimelineEntry => ({ ...tool(id), toolName });
  const group = createActivityGrouper((entry) => lines[entry.id] ?? []);
  const entries = [named('t1', 'read'), named('send', 'intercom'), named('x1', 'exec'), named('t2', 'bash')];
  const rows = group(entries);
  expect(rows.map((row) => row.id)).toEqual(['activity:t1', 'summary:send', 'activity:x1', 'summary:x1']);
  expect(rows.map((row) => row.calls?.map((call) => call.id).join(','))).toEqual(['t1', 'send', 'x1,t2', 'x1']);
  expect(rows.map((row) => (row.payload as { lines?: string[] }).lines)).toEqual([
    undefined,
    ['→ scout "Look"'],
    undefined,
    ['Remembered "a"', 'Moved b'],
  ]);
  expect(group(entries)[1]).toBe(rows[1]);
  lines.send = ['→ scout "Look again"'];
  expect(group(entries)[1]).not.toBe(rows[1]);
});
it('resolves hoisted native sheet selections across prepend re-keying and closes on eviction', () => {
  const lines: Record<string, string[]> = { send: ['→ scout "Look"'] };
  const named = (id: string, toolName: string): TimelineEntry => ({ ...tool(id), toolName });
  const group = createActivityGrouper((entry) => lines[entry.id] ?? []);
  const initial = group([named('t2', 'read'), named('send', 'intercom')]);
  const runSelection = { kind: 'run' as const, entryId: 't2' };
  const summarySelection = { kind: 'summary' as const, entryId: 'send' };

  expect(resolveNativeActivitySelection(initial, runSelection)).toEqual({
    kind: 'run',
    items: [named('t2', 'read')],
  });
  expect(resolveNativeActivitySelection(initial, summarySelection)).toEqual({
    kind: 'summary',
    call: named('send', 'intercom'),
  });

  // Prepending t1 preserves the mounted FlashList cell key activity:t2 via member overlap, while the hoisted selection resolves the expanded run.
  const prepended = group([named('t1', 'grep'), named('t2', 'read'), named('send', 'intercom')]);
  expect(prepended[0]?.id).toBe('activity:t2');
  expect(resolveNativeActivitySelection(prepended, runSelection)).toEqual({
    kind: 'run',
    items: [named('t1', 'grep'), named('t2', 'read')],
  });

  // Evicting the selected entries resolves to null so the hoisted sheet closes cleanly.
  const evicted = group([named('t9', 'bash')]);
  expect(resolveNativeActivitySelection(evicted, runSelection)).toBeNull();
  expect(resolveNativeActivitySelection(evicted, summarySelection)).toBeNull();
});

it('keeps a completed settings switch row as a standalone entry', () => {
  const change: TimelineEntry = { id: 'switch:s', role: 'switch', text: '', timestamp: 5 };
  expect(nativeFold(change)).toBe('entry');
  const group = createActivityGrouper();
  expect(shape(group([tool('a'), change, tool('b')]))).toEqual(['run(a)', 'switch:s', 'run(b)']);
});

it('keeps a call the host presents as a message (narrate) inline instead of folding it into the run', () => {
  const narrate = { ...tool('n'), toolName: 'narrate' };
  const group = createActivityGrouper(undefined, (entry) => entry.toolName !== 'narrate');
  const rows = group([tool('a'), narrate, tool('b')]);
  expect(shape(rows)).toEqual(['run(a)', 'n', 'run(b)']);
  expect(rows[1]).toBe(narrate);
  // Without the predicate every call still folds, as before.
  expect(shape(createActivityGrouper()([tool('a'), narrate, tool('b')]))).toEqual(['run(a,n,b)']);
});

const slotHost = {} as Parameters<typeof ActivityRow>[0]['host'];
const row = (
  payload: { busy?: boolean; ended?: boolean | 'failed' | 'interrupted' },
  calls = [tool('a')],
): TimelineEntry => ({
  id: 'activity:a',
  role: 'tools',
  text: '',
  calls,
  payload,
});
const draw = (entry: TimelineEntry) =>
  renderToStaticMarkup(createElement(ActivityRow, { entry, host: slotHost, selection: null, onSelect: () => {} }));

it('draws the activity strip as a 44pt target with a jade spinner only while busy', () => {
  const busy = draw(row({ busy: true }, [tool('a', { running: true })]));
  expect(busy).toMatch(/data-c="Button"[^>]*data-min="44"/u);
  expect(busy).toMatch(/data-c="Spinner"[^>]*data-color="green"/u);
  const idle = draw(row({ busy: false }));
  expect(idle).toMatch(/data-c="Button"[^>]*data-min="44"/u);
  expect(idle).not.toContain('data-c="Spinner"');
});

it.each([true, false])('opens a sized activity sheet on a six-tool press (running: %s)', (running) => {
  controls.button.mockClear();
  controls.content.mockClear();
  const calls = Array.from({ length: 6 }, (_, index) => ({
    ...tool(String(index), { running: running && index === 5 }),
    toolName: index % 2 ? 'bash' : 'exec',
  }));
  const entry = row({ busy: running }, calls);
  const onSelect = vi.fn<(selection: NativeActivitySelection | null) => void>();
  const strip = renderToStaticMarkup(createElement(ActivityRow, { entry, host: slotHost, selection: null, onSelect }));
  expect(strip).toContain('6 tools · exec, bash');
  const button = controls.button.mock.lastCall![0];
  expect(button.disabled || button.loading).toBeFalsy();
  (button.onPress as () => void)();
  const sheet = renderToStaticMarkup(
    createElement(HoistedActivitySheet, {
      sessionId: 's',
      entries: [entry],
      selection: onSelect.mock.lastCall![0],
      onClose: () => {},
      builtIn: () => null,
    }),
  );
  expect(sheet).toContain(running ? '6 tools · 5 done · 1 running' : '6 tools · 6 done');
  // A plain ScrollView cannot report content height to the native sheet for dynamic sizing.
  const content = controls.content.mock.lastCall![0];
  if (content.scrollable === false) expect(content.snapPoints).toEqual(expect.arrayContaining([expect.anything()]));
});

it('puts the ending cue under the strip, muted when interrupted and red only for a real failure', () => {
  const stopped = draw(row({ ended: 'interrupted' }, [tool('a', { isError: true })]));
  const cue = stopped.indexOf('>Stopped before finishing<');
  expect(cue).toBeGreaterThan(stopped.indexOf('data-c="Button"'));
  expect(stopped).not.toContain('Turn failed');
  const failed = draw(row({ ended: 'failed' }, [tool('a', { isError: true })]));
  expect(failed.indexOf('>Turn failed<')).toBeGreaterThan(failed.indexOf('data-c="Button"'));
  expect(failed).not.toContain('Stopped before finishing');
});

it('tells an interrupted turn from a failed one and drops the cue once the agent answered', () => {
  const failing = tool('a', { isError: true });
  expect(turnEnding([failing], failing)).toBe('interrupted');
  expect(turnEnding([failing, { id: 'x', role: 'assistant', text: '' }], failing)).toBe('interrupted');
  expect(turnEnding([failing, { id: 'r', role: 'assistant', text: 'It failed.' }], failing)).toBeUndefined();
  expect(turnEnding([failing, { id: 'n', role: 'notice', text: 'Run failed', tone: 'error' }], failing)).toBe('failed');
  expect(turnEnding([tool('b')], tool('b'))).toBeUndefined();
  const answered = createActivityGrouper()([failing, { id: 'r', role: 'assistant', text: 'It failed.' }]);
  expect((answered[0]!.payload as { ended?: string }).ended).toBeUndefined();
});

it('reads a cut run lazily in the sheet, showing loading, then an error with Try again', () => {
  expect(activityRunGap(undefined)).toBeNull();
  expect(activityRunGap({ groupCursor: 'c', omittedCalls: 0, loading: false, error: null })).toBeNull();
  const call = { ...tool('a'), activityGroupId: 'g' };
  const entries = [row({}, [call])];
  const sheet = () =>
    renderToStaticMarkup(
      createElement(HoistedActivitySheet, {
        sessionId: 's',
        entries,
        selection: { kind: 'run', entryId: 'a' },
        onClose: () => {},
        builtIn: () => null,
      }),
    );
  runState.requested = [];
  runState.run = { groupCursor: 'cur', omittedCalls: 3, loading: true, error: null };
  expect(sheet()).toContain('data-c="LoadingState"');
  runState.run = { groupCursor: 'cur', omittedCalls: 3, loading: false, error: 'offline' };
  const failed = sheet();
  expect(failed).toContain('data-c="EmptyState"');
  expect(failed).toContain('data-color="error"');
  sheetProps.emptyAction?.();
  expect(runState.requested).toEqual(['cur']);
  runState.run = undefined;
  expect(sheet()).not.toContain('data-c="LoadingState"');
});
