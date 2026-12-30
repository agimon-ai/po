import { afterEach, describe, expect, it, vi } from 'vitest';

import * as taskStore from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore.native';
import type { WebTask } from '../src/types/webTasks';

const state: unknown[] = [];
let hookIndex = 0;
let effects = false;
const cleanups: Array<() => void> = [];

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
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
    if (!effects) return;
    const index = hookIndex++;
    const previous = state[index] as unknown[] | undefined;
    if (deps && previous && deps.every((value, i) => value === previous[i])) return;
    state[index] = deps;
    const dispose = effect();
    if (dispose) cleanups.push(dispose);
  },
  useRef: (current: unknown) => {
    const index = hookIndex++;
    return (state[index] ??= { current });
  },
  useCallback: (cb: unknown) => cb,
  useMemo: (fn: () => unknown) => fn(),
  useId: () => 'test-sheet-id',
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

vi.mock('react-native', () => ({ Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (factory: (theme: Record<string, unknown>) => Record<string, unknown>) =>
      factory({
        spacing: (n: number) => n * 4,
        fontFamily: { sans: 'sans', mono: 'mono' },
        fontSize: { xs: 11, sm: 13, base: 15, lg: 17 },
        lineHeight: { xs: 14, sm: 18, base: 22, lg: 24 },
        lineHeightRelaxed: { sm: 20, base: 24 },
        fontWeight: { medium: '500', semibold: '600' },
        borderRadius: { DEFAULT: 6, md: 8, full: 999 },
        colors: {
          hi: '#fff',
          text: '#eee',
          dim: '#aaa',
          faint: '#777',
          magenta: '#f0f',
          red: '#f00',
          'edge-red': '#900',
          'tint-red': '#300',
          border: '#444',
          deep: '#111',
          panel: '#222',
        },
      }),
  },
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  ageLabel: () => '5m ago',
  fontOf: (family: unknown) => (typeof family === 'string' ? family : 'sans'),
  ...Object.fromEntries(
    [
      'AgentAvatar',
      'Badge',
      'Button',
      'Dot',
      'Input',
      'Label',
      'LiveDuration',
      'Markdown',
      'Select',
      'Sheet',
      'SheetList',
      'ListRow',
      'InfoStrip',
      'Progress',
      'LoadingState',
      'EmptyState',
      'CheckIcon',
      'ChevronLeftIcon',
      'CloseIcon',
      'TaskIcon',
      'SheetBody',
      'SheetContent',
      'SheetFooter',
      'SheetHeader',
      'SheetTitle',
      'Textarea',
    ].map((name) => [name, name]),
  ),
}));

interface Element {
  type: unknown;
  props: {
    [key: string]: unknown;
    onPress?: () => void;
    onChangeText?: (value: string) => void;
    onValueChange?: (value: string) => void;
    children?: unknown;
    footer?: unknown;
  };
}

type SheetComponent = (props: Record<string, unknown>) => Element | null;

const fillDir = new URL('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/', import.meta.url).href;
async function loadSheet(): Promise<SheetComponent> {
  const mod: { TaskDetailSheet: SheetComponent } = await import(
    /* @vite-ignore */ `${fillDir}TaskDetailSheet.native.tsx`
  );
  state.length = 0;
  return (props) => {
    hookIndex = 0;
    return mod.TaskDetailSheet(props);
  };
}

function walk(node: unknown): Array<Element | string> {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  if (typeof element.type === 'function') {
    return walk(element.type(element.props));
  }
  return [
    element,
    ...walk(element.props.children),
    ...walk(element.props.footer),
    ...walk(element.props.ListHeaderComponent),
  ];
}

function findByTestId(root: Element | null, id: string): Element | undefined {
  return walk(root).find((node): node is Element => typeof node !== 'string' && node.props.testID === id);
}

function findByType(root: Element | null, type: string): Element[] {
  return walk(root).filter((node): node is Element => typeof node !== 'string' && node.type === type);
}

function textOf(node: unknown): string {
  return walk(node)
    .filter((entry) => typeof entry === 'string')
    .join('');
}

afterEach(() => {
  effects = false;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  state.length = 0;
  vi.useRealTimers();
});

describe('TaskDetailSheet (native)', () => {
  const clock = '2026-11-24T12:00:00.000Z';

  it('confirms Stop on the exact live run and refuses a replacement', async () => {
    const render = await loadSheet();
    let runId = 'run-1';
    const stop = vi.fn(async () => ({ status: 'submitted' }));
    const send = vi.fn();
    const props = {
      task: {
        id: 8,
        subject: 'Review',
        status: 'in_progress',
        blockedBy: [],
        delegation: { agent: 'test', identity: 'nadia', state: 'running' },
      },
      sessionId: 's1',
      mode: 'view',
      send,
      onClose: vi.fn(),
      controlAllowed: true,
      runControl: {
        version: 2,
        resolveTarget: () => ({ runId, sessionId: 's1', label: 'Nadia #8f21', canSteer: true }),
        stopWithOutcome: stop,
      },
    };
    const press = () => findByTestId(render(props), 'task-detail-stop')?.props.onPress?.();
    press();
    expect(stop).not.toHaveBeenCalled();
    runId = 'run-2';
    press();
    expect(stop).not.toHaveBeenCalled();
    press();
    press();
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-2' }));
    expect(send).not.toHaveBeenCalled();
  });
  it('pins SheetFooter, wraps full subject, renders Markdown, LiveDuration, dependencies, and inline formatted timestamps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(clock));
    const render = await loadSheet();
    const onSelectTask = vi.fn();

    const tasks: WebTask[] = [
      { id: 1, subject: 'Prep build', status: 'completed', blockedBy: [] },
      {
        id: 2,
        subject: 'A long wrapping task subject for mobile viewports',
        description: '- First step\n- Second step',
        activeForm: 'verifying mobile sheet',
        status: 'in_progress',
        blockedBy: [1],
        createdAt: '2026-11-24T11:00:00.000Z',
        updatedAt: '2026-11-24T11:55:00.000Z',
        delegation: {
          agent: 'po-developer',
          identity: 'nadia-po-developer-1',
          state: 'running',
          model: 'claude-sonnet-4-5',
          startedAt: '2026-11-24T11:50:00.000Z',
        },
      },
      { id: 3, subject: 'Ship capture', status: 'pending', blockedBy: [2] },
    ];

    const root = render({
      task: tasks[1],
      tasks,
      sessionId: 's1',
      mode: 'view',
      send: vi.fn(),
      onClose: vi.fn(),
      onSelectTask,
    });

    const sheetContent = findByType(root, 'SheetContent')[0]!;
    expect(sheetContent.props.keep).toBe(false);
    expect((sheetContent.props.footer as Element | undefined)?.type).toBe('SheetFooter');
    expect(textOf(findByTestId(root, 'task-detail-subject-full'))).toBe(
      'A long wrapping task subject for mobile viewports',
    );
    expect(findByType(root, 'Markdown')[0]?.props.text).toBe('- First step\n- Second step');
    expect(findByType(root, 'LiveDuration')).toHaveLength(1);
    expect(textOf(findByTestId(root, 'task-detail-updated'))).toContain('5m ago ·');
    expect(textOf(findByTestId(root, 'task-detail-updated'))).not.toContain('2026-11-24T');

    // Clickable Waits for & derived Blocks chips.
    findByTestId(root, 'task-detail-dep-1')?.props.onPress?.();
    expect(onSelectTask).toHaveBeenCalledWith(1);
    findByTestId(root, 'task-detail-dep-3')?.props.onPress?.();
    expect(onSelectTask).toHaveBeenCalledWith(3);

    // Running delegation allows Message agent and Edit, hides Remove.
    expect(findByTestId(root, 'task-detail-open-message')).toBeDefined();
    expect(findByTestId(root, 'task-detail-open-edit')).toBeDefined();
    expect(findByTestId(root, 'task-detail-remove')).toBeUndefined();
  });

  it('uses Select status picker, Textarea rows, keep=isDirty, disabled Save when clean, and Cancel back to view', async () => {
    const render = await loadSheet();
    const send = vi.fn();
    const onClose = vi.fn();
    const task: WebTask = { id: 5, subject: 'Draft plan', status: 'pending', blockedBy: [] };
    const props = { task, tasks: [task], sessionId: 's1', mode: 'view', send, onClose };

    let root = render(props);
    findByTestId(root, 'task-detail-open-edit')?.props.onPress?.();
    root = render(props);

    expect(findByType(root, 'SheetContent')[0]?.props.keep).toBe(false);
    expect(findByTestId(root, 'task-detail-save')?.props.disabled).toBe(true);
    expect(findByTestId(root, 'task-detail-description-input')?.props.rows).toBe(5);
    expect(findByType(root, 'Select')).toHaveLength(1);

    // Modify subject -> dirty & enabled.
    findByTestId(root, 'task-detail-subject-input')?.props.onChangeText?.('Updated plan');
    root = render(props);
    expect(findByType(root, 'SheetContent')[0]?.props.keep).toBe(true);
    expect(findByTestId(root, 'task-detail-save')?.props.disabled).toBe(false);

    props.task = { ...task, subject: 'Background update' };
    root = render(props);
    expect(findByTestId(root, 'task-detail-subject-input')?.props.value).toBe('Updated plan');
    expect(findByType(root, 'SheetContent')[0]?.props.keep).toBe(true);

    // Cancel returns to view without closing.
    findByTestId(root, 'task-detail-cancel')?.props.onPress?.();
    root = render(props);
    expect(onClose).not.toHaveBeenCalled();
    findByTestId(root, 'task-detail-open-edit')!.props.onPress?.();
    expect(findByTestId(render(props), 'task-detail-subject-input')?.props.value).toBe('Background update');
  });

  it('shows failed delegation error, hides Message agent on failed run, and supports inline 2-step Remove', async () => {
    const render = await loadSheet();
    const send = vi.fn();
    const onClose = vi.fn();
    const failed: WebTask = {
      id: 8,
      subject: 'Audit native stories',
      status: 'failed',
      blockedBy: [],
      delegation: {
        agent: 'po-developer',
        state: 'failed',
        model: 'claude-sonnet-4-5',
        result: {
          status: 'failed',
          error: 'Theme token missing',
          output: 'Failed on Dark story',
          durationMs: 65_000,
          toolCount: 1,
        },
      },
    };
    const props = { task: failed, tasks: [failed], sessionId: 's1', mode: 'view', send, onClose };

    let root = render(props);
    expect(textOf(findByTestId(root, 'task-detail-run-error'))).not.toContain('Theme token missing');
    expect(textOf(findByTestId(root, 'task-detail-run-error'))).toContain('finish this task with the assigned agent.');
    expect(textOf(findByTestId(root, 'task-detail-duration'))).toContain('1m 5s');
    expect(textOf(findByTestId(root, 'task-detail-duration'))).toContain('1 tool call');
    expect(findByTestId(root, 'task-detail-open-message')).toBeUndefined();

    const removeBtn = findByTestId(root, 'task-detail-remove')!;
    expect(removeBtn.props.variant).toBe('danger-outline');
    removeBtn.props.onPress?.();
    root = render(props);

    const confirmBtn = findByTestId(root, 'task-detail-confirm-remove')!;
    expect(confirmBtn.props.variant).toBe('danger');
    confirmBtn.props.onPress?.();
    expect(send).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('displays focused-today badge, recorded run note/reportedRef, and phone-first focus & target edit controls', async () => {
    const render = await loadSheet();
    const send = vi.fn();
    const onClose = vi.fn();
    const today = new Date().toISOString().slice(0, 10);
    const routine: WebTask = {
      id: 14,
      subject: 'Check inbox',
      status: 'pending',
      blockedBy: [],
      metadata: { focus: { day: today, rank: 1 } },
      timebox: { window: '1d', target: 2, anchor: `${today}T00:00:00.000Z`, zone: 'UTC' },
      runs: {
        total: 3,
        window: 1,
        count: 1,
        lastDoneAt: new Date(Date.now() - 60_000).toISOString(),
        lastNote: 'Cleared 4 emails',
        lastReportedRef: 'mail-42',
      },
    };
    const props = { task: routine, tasks: [routine], sessionId: 's1', mode: 'view', send, onClose };

    let root = render(props);
    expect(findByTestId(root, 'task-detail-focused-today')).toBeDefined();
    expect(textOf(findByTestId(root, 'task-detail-run-recorded'))).toBe('Recorded');
    expect(textOf(findByTestId(root, 'task-detail-run-note-text'))).toContain('Cleared 4 emails');
    expect(textOf(findByTestId(root, 'task-detail-run-reported-ref'))).toContain('mail-42');

    findByTestId(root, 'task-detail-open-edit')?.props.onPress?.();
    root = render(props);
    findByTestId(root, 'task-detail-focus-toggle')?.props.onPress?.();
    findByTestId(root, 'task-detail-target-inc')?.props.onPress?.();
    findByTestId(root, 'task-detail-target-dec')?.props.onPress?.();
    findByTestId(root, 'task-detail-target-inc')?.props.onPress?.();
    root = render(props);
    expect(textOf(findByTestId(root, 'task-detail-target-value'))).toBe('3');
    expect(findByTestId(root, 'task-detail-save')?.props.disabled).toBe(false);
  });
});

describe('native task journey', () => {
  const failed: WebTask = {
    id: 7,
    status: 'failed',
    subject: 'Calendar',
    blockedBy: [],
    delegation: {
      runId: 'private-run',
      result: { status: 'failed', error: 'Secret error', output: 'No changes recorded.' },
    },
  };
  const waiting: WebTask = { id: 13, status: 'pending', subject: 'Browser', blockedBy: [7] };
  const done: WebTask = { id: 2, status: 'completed', subject: 'File permissions', blockedBy: [] };
  async function journey() {
    const { NativeTaskJourney }: { NativeTaskJourney: SheetComponent } = await import(
      /* @vite-ignore */ fillDir + 'TasksActivitySection.native.tsx'
    );
    const host = {
      sessionId: 's1',
      sendSessionFrame: vi.fn(),
      handoffComposerDraft: vi.fn(),
      openTransientTab: vi.fn(),
      closeTransientTab: vi.fn(),
      canInteract: true,
    };
    const returnTab = () => ({ id: 'po-task-list' });
    const push = vi.fn();
    const back = vi.fn(() => true);
    const graph = {
      rev: 3,
      readState: 'ready',
      tasks: [waiting, failed, done],
      summary: { total: 17, completed: 14, failed: 1, waiting: 1 },
    };
    function render(route: Record<string, unknown> | null, changes: Record<string, unknown> = {}) {
      hookIndex = 0;
      const root = NativeTaskJourney({
        sessionId: 's1',
        host,
        graph: { ...graph, ...changes },
        nav: route ? { route, depth: 2, push, back, returnTab, update: vi.fn() } : null,
      });
      if (root && typeof root.type === 'function') return root.type(root.props) as Element;
      return root;
    }
    return { host, render, push, back };
  }
  it('routes compact attention rows and uses the whole board total, then keeps active rows in history', async () => {
    const { host, render, push } = await journey();
    const preview = render(null);
    expect(textOf(preview)).toContain('14 of 17 complete');
    const rows = findByType(preview, 'Pressable');
    expect(rows.map((item) => item.props.testID)).toEqual(['activity-task-row-7', 'activity-task-row-13']);
    rows[0]!.props.onPress?.();
    expect(host.openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'po-task-list' }));
    findByTestId(preview, 'activity-task-view-all')!.props.onPress?.();
    expect(host.openTransientTab).toHaveBeenCalledTimes(2);
    const list = render({ kind: 'list' });
    expect(findByTestId(list, 'activity-task-row-2')).toBeUndefined();
    findByType(list, 'Button')
      .find((button) => textOf(button).includes('Completed'))!
      .props.onPress?.();
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ kind: 'history' }));
    const history = render({ kind: 'history' });
    expect(findByTestId(history, 'activity-task-row-7')).toBeDefined();
    findByTestId(history, 'activity-task-row-2')!.props.onPress?.();
    expect(push).toHaveBeenCalledWith({ kind: 'detail', taskId: 2 });
  });
  it('links unresolved dependencies, restores Back, and drafts only once without sending or disclosing failures', async () => {
    const { render, push, host, back } = await journey();
    const blocked = render({ kind: 'detail', taskId: 13 });
    findByTestId(blocked, 'activity-task-row-7')!.props.onPress?.();
    expect(push).toHaveBeenCalledWith({ kind: 'detail', taskId: 7 });
    const detail = render({ kind: 'detail', taskId: 7 });
    expect(findByType(detail, 'Sheet')).toHaveLength(1);
    expect(textOf(detail)).toContain('Blocking #13');
    expect(textOf(detail)).toContain('No changes recorded.');
    expect(textOf(detail)).not.toContain('Secret error');
    expect(textOf(detail)).not.toContain('View failed run');
    const draft = findByTestId(detail, 'task-detail-follow-up')!;
    draft.props.onPress?.();
    draft.props.onPress?.();
    expect(host.handoffComposerDraft).toHaveBeenCalledExactlyOnceWith(
      'What happened with task #7, and what should we check next?',
    );
    expect(host.sendSessionFrame).not.toHaveBeenCalled();
    findByType(detail, 'Button')
      .find((item) => item.props.accessibilityLabel === 'Back')!
      .props.onPress?.();
    expect(back).toHaveBeenCalledOnce();
    host.canInteract = false;
    const restricted = render({ kind: 'detail', taskId: 7 });
    expect(findByTestId(restricted, 'task-detail-follow-up')).toBeUndefined();
    expect(findByTestId(restricted, 'task-detail-actions')).toBeUndefined();
  });
  it('separates unavailable, initial loading, stale rows, and confirmed empty', async () => {
    const { host, render } = await journey();
    expect(findByTestId(render(null, { readState: 'loading' }), 'activity-task-loading')).toBeDefined();
    expect(render(null, { readState: 'empty', tasks: [] })).toBeNull();
    expect(
      findByTestId(render({ kind: 'list' }, { readState: 'empty', tasks: [] }), 'activity-task-empty'),
    ).toBeDefined();
    expect(findByTestId(render(null, { readState: 'refreshing' }), 'activity-task-row-7')).toBeDefined();
    const unavailable = render(null, { readState: 'unavailable' });
    const action = findByTestId(unavailable, 'activity-task-unavailable')!.props.action as { onAction: () => void };
    action.onAction();
    expect(host.sendSessionFrame).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ type: 'task_graph', payload: expect.objectContaining({ action: 'refresh' }) }),
    );
  });

  it.each(['unavailable', 'abort', 'failure', 'unmount'])(
    'keeps native task details safe on run %s',
    async (scenario) => {
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { host, render } = await journey();
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const pending = new Promise((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      const resolveRun = vi.fn((_target: unknown, _signal: AbortSignal) => pending);
      const action = { version: 1, resolveRun, createTab: vi.fn() };
      Object.assign(host, {
        slotData: ({ slot }: { slot: string }) => (slot === 'subagents.open-run' ? [{ data: action }] : []),
      });
      effects = true;
      const route = { kind: 'detail', taskId: 7 };
      render(route);
      expect(resolveRun).toHaveBeenCalledOnce();
      const failure = new Error('private run failure');
      if (scenario === 'unmount') {
        for (const cleanup of cleanups.splice(0)) cleanup();
        expect(resolveRun.mock.calls[0]![1].aborted).toBe(true);
      }
      if (scenario === 'unavailable') resolve({ state: 'unavailable' });
      else reject(scenario === 'abort' ? { name: 'AbortError' } : failure);
      await Promise.resolve();
      if (scenario === 'failure')
        expect(report).toHaveBeenCalledExactlyOnceWith('[po-task] Failed to resolve subagent run');
      else expect(report).not.toHaveBeenCalled();
      if (scenario !== 'unmount') expect(textOf(render(route))).not.toContain('View failed run');
      expect(host.openTransientTab).not.toHaveBeenCalled();
    },
  );

  it('resolves a failed run by stable ID with a return tab and safe task context', async () => {
    const { host, render } = await journey();
    const tab = { id: 'exact-run' };
    const resolveRun = vi.fn(async () => ({ state: 'available', tab }));
    const action = { version: 1, resolveRun, createTab: vi.fn() };
    Object.assign(host, {
      slotData: ({ slot }: { slot: string }) => (slot === 'subagents.open-run' ? [{ data: action }] : []),
    });
    effects = true;
    const route = { kind: 'detail', taskId: 7 };
    expect(textOf(render(route))).not.toContain('View failed run');
    await Promise.resolve();
    const root = render(route, { tasks: [structuredClone(failed)] });
    expect(resolveRun).toHaveBeenCalledOnce();
    expect(resolveRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        runId: 'private-run',
        returnTab: { id: 'po-task-list' },
        anchor: { kind: 'failure' },
        taskContext: {
          taskRef: '#7',
          title: 'Calendar',
          followUpDraft: 'What happened with task #7, and what should we check next?',
        },
      }),
      expect.any(AbortSignal),
    );
    findByType(root, 'Button')
      .find((button) => textOf(button) === 'View failed run')!
      .props.onPress?.();
    expect(host.openTransientTab).toHaveBeenCalledWith(tab);
    const renamed = render(route, { tasks: [{ ...failed, subject: 'Updated' }] });
    expect(textOf(renamed)).not.toContain('View failed run');
    expect(resolveRun).toHaveBeenCalledTimes(2);
    expect(host.sendSessionFrame).not.toHaveBeenCalled();
    expect(host.handoffComposerDraft).not.toHaveBeenCalled();
  });
  it('keeps native history until all refreshed pages land and clears on capability loss', async () => {
    const { render } = await journey();
    const graph = { generation: 'graph', rev: 3, tasks: [waiting], capabilities: { version: 1 } };
    const refreshed = { ...graph, rev: 4 };
    let finish!: (page: unknown) => void;
    const list = vi
      .fn()
      .mockResolvedValueOnce({ ...graph, items: [waiting] })
      .mockResolvedValueOnce({ ...graph, items: [done], next: 'old' })
      .mockResolvedValueOnce({ ...graph, items: [{ ...done, id: 99 }] })
      .mockResolvedValueOnce({ ...refreshed, items: [waiting] })
      .mockResolvedValueOnce({ ...refreshed, items: [{ ...done, id: 33 }], next: 'fresh' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    vi.spyOn(taskStore, 'createTaskQueries').mockReturnValue({
      list,
      detail: vi.fn(),
      relations: vi.fn(),
      dispose: vi.fn(),
    });
    effects = true;
    const history = { kind: 'history', expanded: ['completed'] };
    const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
    render(history, graph);
    await Promise.resolve();
    render(history, graph);
    await wait();
    render(history, refreshed);
    await wait();
    expect(list).toHaveBeenLastCalledWith('completed', 'fresh', 6);
    const pending = render(history, refreshed);
    expect(findByTestId(pending, 'activity-task-row-99')).toBeDefined();
    expect(findByTestId(pending, 'activity-task-row-33')).toBeUndefined();
    expect(findByType(pending, 'LoadingState')).toHaveLength(0);
    finish({ ...refreshed, items: [{ ...done, id: 44 }] });
    await wait();
    const committed = render(history, refreshed);
    expect(findByTestId(committed, 'activity-task-row-99')).toBeUndefined();
    for (const id of [33, 44]) expect(findByTestId(committed, 'activity-task-row-' + id)).toBeDefined();
    expect(
      findByTestId(render(history, { ...refreshed, capabilities: undefined }), 'activity-task-row-44'),
    ).toBeUndefined();
  });
  it('appends remote history, loads an off-page blocker and retries a failed relationship read', async () => {
    const { render, push } = await journey();
    const generation = 'graph-1';
    const base = { rev: 3, generation };
    const graph = { ...base, tasks: [waiting], capabilities: { version: 1 } };
    const next = { ...done, id: 99 };
    const list = vi.fn(async (group: string, cursor?: string) =>
      group === 'active'
        ? { ...base, items: [waiting] }
        : cursor
          ? { ...base, items: [next] }
          : { ...base, items: [done], next: 'second' },
    );
    const relations = vi.fn(async (id: number, direction: string) => ({
      ...base,
      items: direction === 'blockers' && id === 13 ? [failed] : [],
    }));
    const query = {
      list,
      relations,
      detail: vi.fn(async (id: number) => ({
        ...base,
        task: id === 7 ? failed : waiting,
        blockerCount: 1,
        dependantCount: 0,
      })),
      dispose: vi.fn(),
    };
    vi.spyOn(taskStore, 'createTaskQueries').mockReturnValue(query);
    effects = true;
    const history = { kind: 'history' };
    const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
    render(history, graph);
    await Promise.resolve();
    render(history, graph);
    await wait();
    const first = render(history, graph);
    findByType(first, 'Button')
      .find((item) => textOf(item) === 'Show more')!
      .props.onPress?.();
    const expanded = { ...history, expanded: ['completed'] };
    render(expanded, graph);
    await wait();
    expect(list).toHaveBeenCalledWith('completed', 'second', 6);
    const second = render(expanded, graph);
    for (const id of [2, 13, 99]) expect(findByTestId(second, 'activity-task-row-' + id)).toBeDefined();
    const detail = { kind: 'detail', taskId: 13 };
    relations.mockRejectedValueOnce(new Error('offline'));
    render(detail, graph);
    await wait();
    const unavailable = render(detail, graph);
    findByType(unavailable, 'Button')
      .find((button) => textOf(button) === 'Retry')!
      .props.onPress?.();
    render(detail, graph);
    await wait();
    const recovered = render(detail, graph);
    findByTestId(recovered, 'activity-task-row-7')!.props.onPress?.();
    expect(push).toHaveBeenCalledWith({ kind: 'detail', taskId: 7 });
  });
});
