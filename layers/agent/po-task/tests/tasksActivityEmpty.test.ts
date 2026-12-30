import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  tasksChannel as webChannel,
  tasks as webTasks,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore';
import {
  tasksChannel as nativeChannel,
  tasks as nativeTasks,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore.native';
import {
  createTaskNavigation,
  type TaskRoute,
} from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/taskNavigation';
import type { WebTask } from '../src/types/webTasks';
let navigation: ReturnType<typeof createTaskNavigation> | null = null;
function enter(initial: TaskRoute) {
  navigation = createTaskNavigation('activity-session', initial, () => ({
    id: 'tasks',
    label: 'Tasks',
    panel: () => null,
  }));
  state.length = 0;
}
const state: unknown[] = [];
let hookIndex = 0;
const effects: Array<{ run: () => void | (() => void); deps: unknown[] }> = [];

// Keep state across explicit renders, without mounting the host's UI primitives.
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hookIndex++;
    if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
    return [
      state[index],
      (next: unknown) => {
        state[index] = typeof next === 'function' ? next(state[index]) : next;
      },
    ];
  },
  useEffect: (run: () => void | (() => void), deps: unknown[] = []) => effects.push({ run, deps }),
  useContext: () => navigation,
  useMemo: (fn: () => unknown) => fn(),
  useId: () => 'id',
  useRef: (initial: unknown) => ({ current: initial }),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('@tanstack/react-store', () => ({
  useStore: (store: { state: unknown }, select: (state: unknown) => unknown) => select(store.state),
}));
vi.mock('react-native', () => ({ ScrollView: 'ScrollView', Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ title: (ink: string) => ink }) },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  fontOf: (family: unknown) => (typeof family === 'string' ? family : 'sans'),
  ...Object.fromEntries(
    [
      'Sheet',
      'SheetHeader',
      'SheetList',
      'SheetBody',
      'SheetContent',
      'SheetTitle',
      'CloseIcon',
      'ChevronLeftIcon',
      'Progress',
      'LoadingState',
      'InfoStrip',
      'CheckIcon',
      'AgentAvatar',
      'Badge',
      'Button',
      'ChevronDownIcon',
      'ChevronRightIcon',
      'Dialog',
      'DialogBody',
      'DialogContent',
      'DialogDescription',
      'DialogFooter',
      'DialogHeader',
      'DialogTitle',
      'Dot',
      'DropdownMenu',
      'DropdownMenuTrigger',
      'DropdownMenuContent',
      'DropdownMenuItem',
      'EditIcon',
      'EmptyState',
      'KebabIcon',
      'MessageIcon',
      'TaskIcon',
      'TrashIcon',
      'ListRow',
    ].map((name) => [name, name]),
  ),
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/TaskDetailSheet.native', () => ({
  TaskDetailSheet: 'TaskDetailSheet',
}));

interface Element {
  type: unknown;
  props: {
    [key: string]: unknown;
    onClick?: () => void;
    onPress?: () => void;
  };
}
type Section = (props: unknown) => Element | null;

// The root tsconfig leaves frontend sources to tsconfig.web/native, so the sections load by path.
const sections = new URL('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/', import.meta.url).href;
async function section(file: string): Promise<Section> {
  const module: { TasksActivitySection: Section } = await import(/* @vite-ignore */ `${sections}${file}`);
  state.length = 0;
  return (input) => {
    hookIndex = 0;
    return materialize(module.TasksActivitySection(input));
  };
}
const props = (sessionId: string | null) => ({ sessionId, sendSessionFrame: vi.fn(), openTransientTab: vi.fn() });

afterEach(() => {
  effects.length = 0;
  navigation = null;
  webTasks.reset();
  nativeTasks.reset();
  vi.useRealTimers();
});

const components = new Set([
  'NativeTaskJourney',
  'TaskPreview',
  'Loading',
  'ReadError',
  'Updating',
  'Completion',
  'RecurringEntry',
  'TaskRow',
  'TaskListSheet',
  'TaskContent',
  'TaskPages',
  'TaskView',
  'RecurringTask',
  'RunButton',
  'TaskDetailDialog',
  'InlineFooter',
  'TaskFacts',
  'Fact',
]);
function materialize(root: Element | null): Element | null {
  if (!root || typeof root !== 'object') return root;
  if (Array.isArray(root)) return root.map(materialize) as unknown as Element;
  if (typeof root.type === 'function' && components.has(root.type.name)) return materialize(root.type(root.props));
  if (!root.props) return root;
  const children = root.props['children'];
  return { ...root, props: { ...root.props, children: materialize(children as Element) } };
}
function tree(node: unknown): Array<Element | string> {
  if (Array.isArray(node)) return node.flatMap(tree);
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  // Render the section's own rows, but keep imported UI components opaque.
  if (typeof element.type === 'function' && 'task' in element.props && 'now' in element.props) {
    return tree(element.type(element.props));
  }
  return [
    element,
    ...['children', 'title', 'description', 'ListHeaderComponent', 'trailing'].flatMap((key) =>
      tree(element.props[key]),
    ),
  ];
}

function find(root: Element | null, id: string) {
  return tree(root).find(
    (node): node is Element =>
      typeof node !== 'string' && (node.props.testID === id || node.props['data-testid'] === id),
  );
}

function text(root: Element | null) {
  return tree(root)
    .filter((node) => typeof node === 'string')
    .join('');
}

function press(element: Element | undefined) {
  const handler = element?.props.onPress ?? element?.props.onClick;
  expect(handler).toEqual(expect.any(Function));
  (handler as (event: unknown) => void)?.({ currentTarget: { closest: () => ({ scrollTop: 130 }) } });
}

describe.each([
  { platform: 'web', file: 'TasksActivitySection.tsx', channel: webChannel },
  { platform: 'native', file: 'TasksActivitySection.native.tsx', channel: nativeChannel },
])('$platform tasks activity', ({ file, channel, platform }) => {
  const clock = '2026-11-24T03:00:00Z';
  const anchor = '2026-11-24T00:00:00Z';
  const sessionId = 'activity-session';
  const list: WebTask[] = [
    {
      id: 1,
      subject: 'Write',
      status: 'in_progress',
      activeForm: 'Writing',
      blockedBy: [2],
      delegation: { agent: 'developer', identity: 'nadia-developer-1' },
      timebox: { window: '2h', anchor, zone: 'UTC' },
    },
    { id: 2, subject: 'Review', status: 'completed', blockedBy: [] },
    { id: 3, subject: 'Publish', status: 'failed', blockedBy: [] },
    {
      id: 4,
      subject: 'Daily check',
      status: 'failed',
      blockedBy: [],
      timebox: { window: '1d', target: 2, anchor, zone: 'UTC' },
      runs: { window: 1, count: 2, total: 9, lastDoneAt: clock },
    },
    {
      id: 5,
      subject: 'Daily sweep',
      status: 'pending',
      blockedBy: [],
      timebox: { window: '1d', target: 1, anchor, zone: 'UTC' },
    },
    { id: 6, subject: 'Plan', status: 'pending', blockedBy: [] },
  ];

  const summary = {
    total: 17,
    completed: 14,
    inProgress: 0,
    waiting: 1,
    failed: 1,
    pending: 1,
    recurring: 2,
    runningDelegations: 0,
  };
  it('previews authoritative totals with failures first, waiting visible and no recurring or completed rows', async () => {
    channel.apply(sessionId, { rev: 1, tasks: list, summary, preview: [list[2], list[0], list[5]] });
    const render = await section(file),
      input = props(sessionId);
    const root = render(input);
    expect(text(root)).toContain('14 of 17 complete');
    expect(text(root)).toContain('View all 17');
    if (platform === 'web') {
      expect(text(root)).toMatch(/WriteWaiting.*Plan.*View all 17/);
      expect(find(root, 'activity-task-view-all')?.props).toMatchObject({ variant: 'link', size: 'sm' });
    }
    expect(text(root)).toMatch(/PublishFailed.*WriteWaiting/);
    expect(find(root, 'activity-task-row-4')).toBeUndefined();
    expect(find(root, 'activity-task-row-2')).toBeUndefined();
    press(find(root, 'activity-task-row-3'));
    expect(input.openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'po-task-list' }));
    enter({ kind: 'list' });
    expect(find(render(input), 'activity-task-row-2')).toBeUndefined();
    enter({ kind: 'history' });
    expect(find(render(input), 'activity-task-row-2')).toBeDefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(clock));
    enter({ kind: 'recurring' });
    const routines = text(render(input));
    expect(routines).toContain('Daily check');
    expect(routines).toContain('9');
    expect(routines).not.toContain('Publish');
  });
  it('caps the preview at three without partial progress and keeps the explicit entry', async () => {
    const rows = [1, 2, 3, 4, 5].map((id) => ({ id, subject: 'Task ' + id, status: 'pending', blockedBy: [] }));
    channel.apply(sessionId, { rev: 1, tasks: rows });
    const render = await section(file);
    const input = props(sessionId);
    const root = render(input);
    expect(find(root, 'activity-task-row-3')).toBeDefined();
    expect(find(root, 'activity-task-row-4')).toBeUndefined();
    expect(find(root, 'activity-task-progress')).toBeUndefined();
    expect(text(root)).not.toContain('View all 5');
    press(find(root, 'activity-task-view-all'));
    expect(input.openTransientTab).toHaveBeenCalledOnce();
  });
  it('distinguishes loading, unavailable, confirmed empty and fully completed', async () => {
    const render = await section(file);
    const input = props(sessionId);
    expect(render(props(null))).toBeNull();
    expect(find(render(input), 'activity-task-loading')).toBeDefined();
    channel.apply(sessionId, { rev: 1, tasks: [], error: 'unavailable' });
    const unavailable = render(input);
    expect(find(unavailable, 'activity-task-unavailable')).toBeDefined();
    channel.apply(sessionId, { rev: 2, tasks: [] });
    expect(render(input)).toBeNull();
    enter({ kind: 'list' });
    const empty = render(input);
    expect(text(empty)).toContain('No tasks yet');
    expect(find(empty, 'activity-task-empty')?.props['action']).toBeUndefined();
    effects.length = 0;
    navigation = null;
    state.length = 0;
    channel.apply(sessionId, {
      rev: 3,
      tasks: [list[1]],
      summary: { ...summary, completed: 17, waiting: 0, pending: 0, failed: 0 },
    });
    const finished = render(input);
    if (platform === 'web') {
      expect(text(finished)).toBe('All completeView all 17');
      press(find(finished, 'activity-task-view-all'));
      expect(input.openTransientTab).toHaveBeenCalledOnce();
    } else expect(text(finished)).toContain('All 17 tasks complete');
  });
  it('navigates only the selected session page and shows a refreshed page one', async () => {
    const input = props(sessionId);
    const render = await section(file);
    enter({ kind: 'list' });
    const paging = {
      page: 1,
      pages: 2,
      active: 6,
      blocked: 1,
      offPage: 3,
      generation: 'test',
      sequence: 0,
      next: 'cursor',
    };
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: i + 1,
      subject: 'task ' + i,
      status: 'pending',
      blockedBy: [],
    }));
    channel.apply(sessionId, { rev: 1, tasks: rows, paging });
    const button = (name: string) =>
      tree(render(input)).find((node): node is Element => typeof node !== 'string' && node.props.children === name);
    expect(find(render(input), 'activity-task-progress')).toBeUndefined();
    expect(button('Previous')?.props.disabled).toBe(true);
    press(button('Next'));
    expect(input.sendSessionFrame).toHaveBeenCalledWith(sessionId, {
      type: 'task_graph',
      payload: { continuation: 'cursor', generation: 'test', sequence: 0 },
    });
    channel.apply(sessionId, {
      rev: 1,
      tasks: rows,
      paging: { ...paging, page: 2, next: undefined, previous: 'back', sequence: 1 },
    });
    expect(button('Next')?.props.disabled).toBe(true);
    press(button('Previous'));
    expect(input.sendSessionFrame).toHaveBeenCalledWith(sessionId, {
      type: 'task_graph',
      payload: { continuation: 'back', generation: 'test', sequence: 1 },
    });
    channel.apply(sessionId, { rev: 2, tasks: rows, paging: { ...paging, refreshed: true, sequence: 2 } });
    if (file === 'TasksActivitySection.tsx') expect(text(render(input))).toContain('Tasks changed. Showing page 1.');
  });

  it('tracks detail by stable ID and drops it after deletion', async () => {
    channel.apply(sessionId, { rev: 1, tasks: [list[5]] });
    enter({ kind: 'detail', taskId: 6 });
    const render = await section(file);
    const input = props(sessionId);
    const read = () => {
      const root = render(input);
      const selected = tree(root).find(
        (node): node is Element => typeof node !== 'string' && node.props['mode'] === 'view',
      )?.props['task'] as WebTask | undefined;
      return selected?.subject ?? text(root);
    };
    expect(read()).toContain('Plan');
    channel.apply(sessionId, { rev: 2, tasks: [list[1], list[5]] });
    expect(read()).toContain('Plan');
    channel.apply(sessionId, { rev: 3, tasks: [list[1]] });
    expect(read()).not.toContain('Plan');
  });
});

it('hands off only an unsent safe question, once, and never exposes raw failure text', async () => {
  const sessionId = 'activity-session';
  const input = { ...props(sessionId), canInteract: true, handoffComposerDraft: vi.fn() };
  webChannel.apply(sessionId, {
    rev: 1,
    tasks: [
      {
        id: 7,
        status: 'failed',
        subject: 'Private project',
        blockedBy: [],
        delegation: { result: { status: 'failed', error: 'private stack', output: 'one failed' } },
      },
    ],
  });
  enter({ kind: 'detail', taskId: 7 });
  const render = await section('TasksActivitySection.tsx');
  const root = render(input);
  expect(text(root)).toContain('one failed');
  expect(text(root)).not.toContain('private stack');
  expect(text(root)).not.toContain('View failed run');
  const draft = find(root, 'task-detail-draft');
  press(draft);
  press(draft);
  expect(input.handoffComposerDraft).toHaveBeenCalledExactlyOnceWith(
    'What happened with task #7, and what should we check next?',
  );
  expect(input.sendSessionFrame).not.toHaveBeenCalled();
  expect(find(render({ ...input, canInteract: false }), 'task-detail-draft')).toBeUndefined();
});

// Flush only the selected read effect. DOM focus/media and clock hooks stay unmounted.
async function load(dependency: unknown) {
  const effect = effects.find((entry) => entry.deps.includes(dependency));
  expect(effect).toBeDefined();
  const cleanup = effect?.run();
  await Promise.resolve();
  await Promise.resolve();
  cleanup?.();
}
async function webBody(name: 'TaskPages' | 'TaskView', initial: TaskRoute) {
  const module: Record<string, Section> = await import(/* @vite-ignore */ sections + name + '.tsx');
  enter(initial);
  const nav = navigation!;
  return (input: Record<string, unknown>) => {
    hookIndex = 0;
    effects.length = 0;
    const route = nav.snapshot().at(-1);
    return materialize(module[name]!({ ...input, nav: { ...nav, route } }));
  };
}

it('appends completed pages, retaining rows across a failed read and retry', async () => {
  const render = await webBody('TaskPages', { kind: 'history' });
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [{ subject: 'First' }], next: 'next' })
    .mockResolvedValueOnce({ error: 'unavailable' })
    .mockResolvedValueOnce({ items: [{ subject: 'Last' }] });
  const queries = { list };
  const read = () =>
    render({
      queries,
      source: 'completed',
      fallback: [],
      children: (items: WebTask[]) => items.map((task) => task.subject),
    });
  expect(find(read(), 'activity-task-loading')).toBeDefined();
  await load(queries);
  const first = read();
  expect(text(first)).toContain('First');
  press(
    tree(first).find((node): node is Element => typeof node !== 'string' && node.props['children'] === 'Show more'),
  );
  read();
  await load(queries);
  const failed = read();
  expect(text(failed)).toContain('First');
  press(find(failed, 'activity-task-retry'));
  read();
  await load(queries);
  expect(text(read())).toBe('FirstLast');
  expect(list.mock.calls).toEqual([
    ['completed', undefined, 6],
    ['completed', 'next', 6],
    ['completed', 'next', 6],
  ]);
});

it('ignores stale run responses after navigation and reports only active resolution failures', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const sessionId = 'activity-session';
    const render = await webBody('TaskView', { kind: 'detail', taskId: 7 });
    let resolveStale!: (value: unknown) => void;
    const stale = new Promise((resolve) => {
      resolveStale = resolve;
    });
    const failure = new Error('private run failure');
    const action = {
      resolveRun: vi
        .fn()
        .mockReturnValueOnce(stale)
        .mockResolvedValueOnce({ state: 'available', tab: { id: 'current' } })
        .mockResolvedValueOnce({ state: 'missing' })
        .mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
        .mockRejectedValueOnce(failure),
    };
    const host = { ...props(sessionId), slotData: () => [{ data: action }] };
    const tasks = [7, 8].map((id) => ({
      id,
      subject: 'Cleanup',
      status: 'failed',
      blockedBy: [],
      delegation: { runId: String(id) },
    }));
    const read = (id: number) => render({ sessionId, state: { tasks }, host, id });
    read(7);
    const cleanup = effects.find((entry) => entry.deps.includes(action))!.run();
    cleanup?.();
    expect(action.resolveRun.mock.calls[0]![1].aborted).toBe(true);
    read(8);
    await load(action);
    resolveStale({ state: 'available', tab: { id: 'stale' } });
    await Promise.resolve();
    expect(text(read(8))).toContain('View failed run');
    await load(action);
    expect(text(read(8))).not.toContain('View failed run');
    await load(action);
    expect(report).not.toHaveBeenCalled();
    await load(action);
    expect(report).toHaveBeenCalledExactlyOnceWith('[po-task] Failed to resolve subagent run');
    expect(text(read(8))).not.toContain('View failed run');
    expect(host.openTransientTab).not.toHaveBeenCalled();
  } finally {
    report.mockRestore();
  }
});

it('reads an off-page blocker and resolves only its exact failed run with a return path', async () => {
  const sessionId = 'activity-session';
  const render = await webBody('TaskView', { kind: 'detail', taskId: 7 });
  const runTab = { id: 'resolved-tab' };
  const action = { resolveRun: vi.fn(async () => ({ state: 'available', tab: runTab })) };
  const host = { ...props(sessionId), slotData: () => [{ data: action }] };
  const task = {
    id: 7,
    subject: 'Cleanup',
    status: 'failed',
    blockedBy: [],
    delegation: { runId: 'run-77', identity: 'worker', result: { status: 'failed', error: 'secret' } },
  };
  const queries = {
    detail: vi.fn(async () => ({ task, blockerCount: 0, dependantCount: 1 })),
    relations: vi.fn(async () => ({ items: [{ id: 13, subject: 'Retest', status: 'pending', blockedBy: [7] }] })),
  };
  const select = vi.fn();
  const read = () => render({ sessionId, state: { tasks: [], rev: 1 }, host, queries, select, id: 7 });
  expect(find(read(), 'activity-task-loading')).toBeDefined();
  await load(queries);
  expect(queries.detail).toHaveBeenCalledWith(7);
  expect(text(read())).not.toContain('View failed run');
  const relationEffect = effects.find((entry) => entry.deps.includes('dependants'));
  expect(relationEffect).toBeDefined();
  relationEffect?.run();
  await load(action);
  const loaded = read();
  expect(text(loaded)).toContain('Blocking');
  expect(text(loaded)).not.toContain('secret');
  expect(queries.relations).toHaveBeenCalledWith(7, 'dependants', undefined);
  press(find(loaded, 'activity-task-row-13'));
  expect(select).toHaveBeenCalledWith(13);
  expect(action.resolveRun).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId,
      runId: 'run-77',
      identity: 'worker',
      anchor: { kind: 'failure' },
      returnTab: expect.objectContaining({ id: 'tasks' }),
      taskContext: {
        taskRef: '#7',
        title: 'Cleanup',
        followUpDraft: 'What happened with task #7, and what should we check next?',
      },
    }),
    expect.any(AbortSignal),
  );
  press(
    tree(loaded).find((node): node is Element => typeof node !== 'string' && node.props['data-task-focus'] === 'run'),
  );
  expect(host.openTransientTab).toHaveBeenCalledWith(runTab);
  expect(host.sendSessionFrame).not.toHaveBeenCalled();
  expect(navigation?.snapshot()[0]).toMatchObject({ offset: 130, focus: 'run' });
});

it('sends only the graph refresh request on Retry and keeps stale rows visible', async () => {
  const sessionId = 'activity-session';
  const input = props(sessionId);
  const render = await section('TasksActivitySection.tsx');
  webChannel.apply(sessionId, {
    rev: 1,
    tasks: [{ id: 1, subject: 'Retained', status: 'in_progress', blockedBy: [] }],
  });
  webChannel.apply(sessionId, { rev: 1, tasks: [], error: 'unavailable' });
  const root = render(input);
  expect(text(root)).toContain('Retained');
  press(find(root, 'activity-task-retry'));
  expect(input.sendSessionFrame).toHaveBeenCalledExactlyOnceWith(sessionId, {
    type: 'task_graph',
    payload: { action: 'refresh', requestId: expect.any(String) },
  });
  expect(text(render(input))).toContain('Updating');
  expect(text(render(input))).toContain('Retained');
});

it('returns from detail through sheet dismissal and restores history expansion, scroll and row focus', async () => {
  const sessionId = 'activity-session';
  webChannel.apply(sessionId, {
    rev: 1,
    tasks: [{ id: 3, subject: 'Completed task', status: 'completed', blockedBy: [] }],
  });
  const render = await section('TasksActivitySection.tsx');
  enter({ kind: 'list', expanded: ['history'] });
  const host = { ...props(sessionId), closeTransientTab: vi.fn() };
  const attachBody = (root: Element | null, node: unknown) => {
    const body = tree(root).find((node): node is Element => typeof node !== 'string' && 'data-task-body' in node.props);
    const attach = body?.props['ref'] as (element: unknown) => void;
    attach(node);
  };
  const initial = render(host);
  const row = find(initial, 'activity-task-row-3');
  const target = {
    focus: vi.fn(),
    dataset: { taskFocus: 'row-3' },
    closest: () => ({ getAttribute: () => 'history' }),
  };
  attachBody(initial, { scrollTop: 240, querySelector: () => target });
  press(row);
  expect(navigation?.snapshot().at(-1)).toMatchObject({ kind: 'detail', taskId: 3 });
  const dismiss = () => {
    const sheet = tree(render(host)).find(
      (node): node is Element => typeof node !== 'string' && 'onOpenChange' in node.props,
    );
    (sheet!.props['onOpenChange'] as (value: boolean) => void)(false);
  };
  dismiss();
  expect(host.closeTransientTab).not.toHaveBeenCalled();
  expect(navigation?.snapshot()[0]).toMatchObject({
    kind: 'list',
    expanded: ['history'],
    focus: 'row-3:history',
    offset: 240,
  });
  const restored = { scrollTop: 0, querySelector: () => null, querySelectorAll: () => [target] };
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  try {
    attachBody(render(host), restored);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(restored.scrollTop).toBe(240);
  expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
  dismiss();
  expect(host.closeTransientTab).toHaveBeenCalledExactlyOnceWith('po-task-list');
});

function deferredRead() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('replays visible depth atomically with fresh cursors and ignores late page errors', async () => {
  const render = await webBody('TaskPages', { kind: 'history', expanded: ['completed'] });
  const late = deferredRead();
  const last = deferredRead();
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [{ subject: 'one' }], next: 'old' })
    .mockResolvedValueOnce({ items: [{ subject: 'two' }] })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ items: [{ subject: 'three' }], next: 'new' })
    .mockReturnValueOnce(last.promise);
  const queries = { list };
  const read = (rev: number, source = 'completed') =>
    render({ queries, rev, source, fallback: [], children: (items: WebTask[]) => items.map((item) => item.subject) });
  read(1);
  await load(queries);
  expect(text(read(2))).toBe('onetwo');
  const cleanup = effects[0]!.run();
  cleanup?.();
  read(3);
  effects[0]!.run();
  await Promise.resolve();
  expect(text(read(3))).toBe('onetwo');
  expect(list.mock.calls.map(([, cursor]) => cursor)).toEqual([undefined, 'old', undefined, undefined, 'new']);
  last.resolve({ items: [{ subject: 'four' }] });
  await Promise.resolve();
  late.resolve({ error: 'unavailable' });
  await Promise.resolve();
  expect(text(read(3))).toBe('threefour');
  expect(find(read(3, 'active'), 'activity-task-loading')).toBeDefined();
});

it('keeps detail through revalidation, retries failures and clears on task switch or deletion', async () => {
  const render = await webBody('TaskView', { kind: 'detail', taskId: 7 });
  const late = deferredRead();
  const task = { id: 7, subject: 'Confirmed', status: 'pending', blockedBy: [] };
  const queries = {
    detail: vi
      .fn()
      .mockResolvedValueOnce({ task })
      .mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ task: { ...task, subject: 'Updated' } })
      .mockResolvedValueOnce({ error: 'missing' }),
  };
  const sessionId = 'activity-session';
  const read = (rev: number, id = 7) =>
    render({ queries, id, sessionId, host: props(sessionId), state: { rev, tasks: [] } });
  read(1);
  await load(queries);
  expect(text(read(2))).toContain('Confirmed');
  const cleanup = effects[0]!.run();
  cleanup?.();
  read(3);
  await load(queries);
  const stale = read(3);
  expect(text(stale)).toContain('Confirmed');
  press(find(stale, 'activity-task-retry'));
  read(3);
  await load(queries);
  late.resolve({ error: 'missing' });
  await late.promise;
  await Promise.resolve();
  expect(text(read(3))).toContain('Updated');
  expect(find(read(3, 8), 'activity-task-loading')).toBeDefined();
  read(4);
  await load(queries);
  expect(text(read(4))).toContain('Task no longer available');
});

it('retries a cached preview by GET and ignores older saved revisions without waking the session', async () => {
  bindSessionApiWorkspace(() => 'work');
  try {
    const render = await section('TasksActivitySection.tsx');
    const sessionId = 'activity-session';
    const task = { id: 1, subject: 'Retained', status: 'pending', blockedBy: [] };
    webChannel.apply(sessionId, { generation: 'stream', tasks: [task], rev: 4 });
    const transport = vi.fn(async () => Response.json({ generation: 'saved', items: [], rev: 3 }));
    transport.mockRejectedValueOnce(new Error('offline'));
    const host = { ...props(sessionId), sessionApiTransport: transport };
    const read = () => {
      effects.length = 0;
      render(host);
      return effects.find((effect) => effect.deps.includes(transport))!;
    };
    const first = read();
    first.run();
    await vi.waitFor(() => expect(webTasks.select(webTasks.store.state, sessionId).refreshError).toBe('unavailable'));
    press(find(render(host), 'activity-task-retry'));
    const retry = read();
    expect(retry.deps).not.toEqual(first.deps);
    retry.run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transport).toHaveBeenCalledTimes(2);
    expect(text(render(host))).toContain('Retained');
    expect(host.sendSessionFrame).not.toHaveBeenCalled();
  } finally {
    bindSessionApiWorkspace(() => undefined);
  }
});

it('reads a visible saved Activity without a frame and discards late responses after replacement or live data', async () => {
  bindSessionApiWorkspace(() => 'work');
  const render = await section('TasksActivitySection.tsx');
  const task = { id: 1, subject: 'Saved task', status: 'pending', blockedBy: [] };
  const reply = () => Response.json({ generation: 'saved', rev: 2, items: [task] });
  const transport = vi.fn(async () => reply());
  const host = { ...props('saved'), sessionApiTransport: transport };
  const mount = (sessionId: string, surfaceVisible = true) => {
    effects.length = 0;
    render({ ...host, sessionId, surfaceVisible });
    return effects.find((effect) => effect.deps.includes(transport))!.run();
  };
  try {
    mount('saved', false);
    expect(transport).not.toHaveBeenCalled();
    mount('previous-preset');
    webTasks.reset();
    const discard = mount('old');
    discard?.();
    mount('live');
    webChannel.apply('live', { generation: 'live', tasks: [], rev: 0 });
    mount('saved');
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/work/sessions/saved/plugins/task/tasks?group=active&limit=3',
      expect.objectContaining({ method: 'GET' }),
    );
    await vi.waitFor(() => expect(webTasks.select(webTasks.store.state, 'saved').tasks).toEqual([task]));
    expect(webTasks.select(webTasks.store.state, 'previous-preset').readState).toBe('loading');
    expect(webTasks.select(webTasks.store.state, 'old').readState).toBe('loading');
    expect(webTasks.select(webTasks.store.state, 'live').generation).toBe('live');
    webChannel.apply('cached', { generation: 'stream', tasks: [], rev: 1 });
    mount('cached');
    await vi.waitFor(() => expect(webTasks.select(webTasks.store.state, 'cached').tasks).toEqual([task]));
    webChannel.apply('cached', { generation: 'stream', tasks: [], rev: 1 });
    expect(webTasks.select(webTasks.store.state, 'cached').rev).toBe(2);
    webChannel.apply('cached', { generation: 'stream', tasks: [], rev: 3 });
    expect(webTasks.select(webTasks.store.state, 'cached').rev).toBe(3);
    const summary = {
      total: 52,
      completed: 52,
      inProgress: 0,
      waiting: 0,
      pending: 0,
      failed: 0,
      recurring: 0,
      runningDelegations: 0,
    };
    transport
      .mockClear()
      .mockResolvedValueOnce(Response.json({ generation: 'finished', rev: 8, items: [], total: 0, summary }));
    mount('finished');
    await vi.waitFor(() =>
      expect(webTasks.select(webTasks.store.state, 'finished')).toMatchObject({ readState: 'ready', summary }),
    );
    expect(transport).toHaveBeenCalledOnce();
    expect(host.sendSessionFrame).not.toHaveBeenCalled();
  } finally {
    bindSessionApiWorkspace(() => undefined);
  }
});
