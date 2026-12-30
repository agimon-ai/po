import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WebTask } from '../src/types/webTasks';

const state: unknown[] = [];
const effects: Array<() => void> = [];
let hookIndex = 0;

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
  useEffect: (cb: () => void) => {
    effects.push(cb);
  },
  useCallback: (cb: unknown) => cb,
  useMemo: (fn: () => unknown) => fn(),
  useId: () => 'test-dialog-id',
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

vi.mock('@agimon-ai/po-web-components', () => ({
  ageLabel: () => '5m ago',
  formatRunDuration: (ms: number) => `${Math.round(ms / 1000)}s`,
  ...Object.fromEntries(
    [
      'AgentAvatar',
      'Badge',
      'Button',
      'Dialog',
      'DialogBody',
      'DialogContent',
      'DialogFooter',
      'DialogHeader',
      'DialogTitle',
      'Dot',
      'Input',
      'Label',
      'LiveDuration',
      'Markdown',
      'Select',
      'SelectContent',
      'SelectItem',
      'SelectTrigger',
      'SelectValue',
      'Textarea',
    ].map((name) => [name, name]),
  ),
}));

interface Element {
  type: unknown;
  props: {
    [key: string]: unknown;
    onClick?: () => void;
    onChange?: (event: { target: { value: string } }) => void;
    onSubmit?: (event?: { preventDefault: () => void }) => void;
    children?: unknown;
  };
}

type DialogComponent = (props: Record<string, unknown>) => Element | null;

const fillDir = new URL('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/', import.meta.url).href;
async function loadDialog(): Promise<DialogComponent> {
  const mod: { TaskDetailDialog: DialogComponent } = await import(/* @vite-ignore */ `${fillDir}TaskDetailDialog.tsx`);
  state.length = 0;
  return (props) => {
    hookIndex = 0;
    effects.length = 0;
    return mod.TaskDetailDialog(props);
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
  return [element, ...walk(element.props.children)];
}

function findByTestId(root: Element | null, id: string): Element | undefined {
  return walk(root).find((node): node is Element => typeof node !== 'string' && node.props['data-testid'] === id);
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
  state.length = 0;
  effects.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('TaskDetailDialog', () => {
  const clock = '2026-11-24T12:00:00.000Z';

  it('renders dismissible header, sibling bar footer, Markdown description, dependencies, openRun, and formatted timestamps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(clock));
    const render = await loadDialog();
    const onSelectTask = vi.fn();
    const openRun = vi.fn();
    const onClose = vi.fn();
    const send = vi.fn();

    const tasks: WebTask[] = [
      { id: 1, subject: 'Prep build', status: 'completed', blockedBy: [] },
      {
        id: 2,
        subject: 'Ship dialog',
        description: '**Ready** with `code`',
        activeForm: 'shipping dialog',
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
      { id: 3, subject: 'Capture screenshots', status: 'pending', blockedBy: [2] },
    ];

    const root = render({
      task: tasks[1],
      tasks,
      sessionId: 's1',
      mode: 'view',
      send,
      onClose,
      onSelectTask,
      openRun,
    });

    const header = findByType(root, 'DialogHeader')[0]!;
    expect(header.props.dismissible).toBe(true);

    // DialogFooter with variant="bar" is a direct child of DialogContent, not inside DialogBody.
    const content = findByType(root, 'DialogContent')[0]!;
    const directChildren = (Array.isArray(content.props.children) ? content.props.children : [content.props.children])
      .flat()
      .filter((child): child is Element => Boolean(child && typeof child === 'object' && 'type' in child));
    expect(directChildren.some((child) => child.type === 'DialogFooter' && child.props.variant === 'bar')).toBe(true);
    const body = findByType(root, 'DialogBody')[0]!;
    expect(findByType(body, 'DialogFooter')).toHaveLength(0);

    // Markdown renders description.
    const markdown = findByType(root, 'Markdown')[0];
    expect(markdown?.props.text).toBe('**Ready** with `code`');

    // Formatted timestamps never emit raw ISO.
    expect(textOf(findByTestId(root, 'task-detail-updated'))).toBe('5m ago');
    expect(textOf(findByTestId(root, 'task-detail-created'))).toBe('5m ago');

    // Clickable Waits for & derived Blocks chips navigate to target task.
    findByTestId(root, 'task-detail-dep-1')?.props.onClick?.();
    expect(onSelectTask).toHaveBeenCalledWith(1);
    findByTestId(root, 'task-detail-dep-3')?.props.onClick?.();
    expect(onSelectTask).toHaveBeenCalledWith(3);

    // The assignee name opens the resolved conversation.
    findByTestId(root, 'task-detail-open-run')?.props.onClick?.();
    expect(openRun).toHaveBeenCalledOnce();

    // Active running delegation allows Message agent and Edit, but hides Remove.
    expect(findByTestId(root, 'task-detail-open-message')).toBeDefined();
    expect(findByTestId(root, 'task-detail-open-edit')).toBeDefined();
    expect(findByTestId(root, 'task-detail-remove')).toBeUndefined();
    expect(findByTestId(root, 'task-detail-close')).toBeDefined();
  });

  it('omits empty facts list and hides Edit/Remove on completed tasks, while showing run error and 2-step remove on failed tasks', async () => {
    const renderMinimal = await loadDialog();
    const minimal: WebTask = { id: 1, subject: 'Done item', status: 'completed', blockedBy: [] };
    const minimalRoot = renderMinimal({
      task: minimal,
      tasks: [minimal],
      sessionId: 's1',
      mode: 'view',
      send: vi.fn(),
      onClose: vi.fn(),
    });
    expect(findByTestId(minimalRoot, 'task-detail-facts')).toBeUndefined();
    expect(findByTestId(minimalRoot, 'task-detail-description')).toBeUndefined();
    expect(findByTestId(minimalRoot, 'task-detail-open-edit')).toBeUndefined();
    expect(findByTestId(minimalRoot, 'task-detail-remove')).toBeUndefined();

    const renderFailed = await loadDialog();
    const send = vi.fn();
    const onClose = vi.fn();
    const failed: WebTask = {
      id: 7,
      subject: 'Verify tests',
      status: 'failed',
      blockedBy: [],
      delegation: {
        agent: 'po-developer',
        state: 'failed',
        model: 'claude-sonnet-4-5',
        result: { status: 'failed', error: 'Assertion mismatch', output: '1 failed', durationMs: 90_000, toolCount: 3 },
      },
    };
    let root = renderFailed({ task: failed, tasks: [failed], sessionId: 's1', mode: 'view', send, onClose });
    expect(textOf(findByTestId(root, 'task-detail-run-error'))).not.toContain('Assertion mismatch');
    expect(textOf(findByTestId(root, 'task-detail-run-error'))).toContain('finish this task with the assigned agent.');
    expect(textOf(findByTestId(root, 'task-detail-run-output'))).toContain('1 failed');
    expect(findByTestId(root, 'task-detail-open-message')).toBeUndefined();

    // Two-step inline remove confirmation.
    const removeBtn = findByTestId(root, 'task-detail-remove')!;
    expect(removeBtn.props.variant).toBe('danger-outline');
    removeBtn.props.onClick?.();
    root = renderFailed({ task: failed, tasks: [failed], sessionId: 's1', mode: 'view', send, onClose });
    const confirmBtn = findByTestId(root, 'task-detail-confirm-remove')!;
    expect(confirmBtn.props.variant).toBe('danger');
    confirmBtn.props.onClick?.();
    expect(send).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('guards Save when unchanged, submits via sibling form attribute, and Cancel returns to view', async () => {
    const render = await loadDialog();
    const send = vi.fn();
    const onClose = vi.fn();
    const task: WebTask = { id: 5, subject: 'Draft plan', status: 'pending', blockedBy: [] };
    const props = { task, tasks: [task], sessionId: 's1', mode: 'view', send, onClose };

    let root = render(props);
    findByTestId(root, 'task-detail-open-edit')?.props.onClick?.();
    root = render(props);

    const saveBtn = findByTestId(root, 'task-detail-save')!;
    expect(saveBtn.props.disabled).toBe(true);
    expect(saveBtn.props.type).toBe('submit');
    const form = findByType(root, 'form')[0]!;
    expect(saveBtn.props.form).toBe(form.props.id);

    // Cancel from view->edit returns to view without closing.
    findByTestId(root, 'task-detail-cancel')?.props.onClick?.();
    root = render(props);
    expect(onClose).not.toHaveBeenCalled();
    expect(findByTestId(root, 'task-detail-dialog')?.props['data-mode']).toBe('view');

    // Re-enter edit, modify subject, and submit.
    findByTestId(root, 'task-detail-open-edit')?.props.onClick?.();
    root = render(props);
    findByTestId(root, 'task-detail-subject-input')?.props.onChange?.({ target: { value: 'Final plan' } });
    root = render(props);
    expect(findByTestId(root, 'task-detail-save')?.props.disabled).toBe(false);
    findByType(root, 'form')[0]?.props.onSubmit?.({ preventDefault: vi.fn() });
    expect(send).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('steers through po-team and keeps the dialog open with the host words when delivery is pending', async () => {
    const render = await loadDialog();
    const send = vi.fn();
    const onClose = vi.fn();
    const steer = vi.fn(async () => ({ status: 'unconfirmed', notice: 'Queued until the run is idle.' }));
    const stop = vi.fn(async () => ({ status: 'submitted' }));
    let runId = 'run-1';
    const task: WebTask = {
      id: 8,
      subject: 'Port adapter',
      status: 'in_progress',
      blockedBy: [],
      delegation: { agent: 'package-dev', identity: 'nadia-package-dev-1', state: 'running' },
    };
    const props = {
      task,
      tasks: [task],
      sessionId: 's1',
      mode: 'message',
      send,
      onClose,
      controlAllowed: true,
      runControl: {
        version: 2,
        resolveTarget: () => ({
          sessionId: 's1',
          identity: 'nadia-package-dev-1',
          runId,
          label: 'Nadia #8f21',
          canSteer: true,
        }),
        steerWithOutcome: steer,
        stopWithOutcome: stop,
      },
    };

    let root = render(props);
    findByTestId(root, 'task-detail-message-input')?.props.onChange?.({ target: { value: ' use the API ' } });
    root = render(props);
    findByType(root, 'form')[0]?.props.onSubmit?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(textOf(render(props))).toContain('Queued until the run is idle.'));
    expect(steer).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', runId, message: 'use the API' }));
    expect(textOf(render(props))).toContain('Copy to draft');
    // A direct steer never also sends a parent prompt, and pending is not success.
    expect(send).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const view = await loadDialog();
    const viewProps = { ...props, mode: 'view' };
    view(viewProps);
    findByTestId(view(viewProps), 'task-detail-stop')?.props.onClick?.();
    expect(stop).not.toHaveBeenCalled();
    expect(textOf(view(viewProps))).toContain('Stop Nadia #8f21?');
    runId = 'run-2';
    findByTestId(view(viewProps), 'task-detail-stop')?.props.onClick?.();
    expect(stop).not.toHaveBeenCalled();
    expect(textOf(view(viewProps))).toContain('unavailable or has changed');
    findByTestId(view(viewProps), 'task-detail-stop')?.props.onClick?.();
    findByTestId(view(viewProps), 'task-detail-stop')?.props.onClick?.();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-2' })));
    expect(send).not.toHaveBeenCalled();
    const legacy = await loadDialog();
    const v1 = { ...props, runControl: { version: 1, steer, stop } };
    expect(textOf(legacy(v1))).toContain('Ask main session about this task');
    expect(send).not.toHaveBeenCalled();
  });
  it('displays focused-today badge, recorded run note/reportedRef, and phone-first focus & target edit controls', async () => {
    const render = await loadDialog();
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

    findByTestId(root, 'task-detail-open-edit')?.props.onClick?.();
    root = render(props);
    findByTestId(root, 'task-detail-focus-toggle')?.props.onClick?.();
    findByTestId(root, 'task-detail-target-inc')?.props.onClick?.();
    findByTestId(root, 'task-detail-target-dec')?.props.onClick?.();
    findByTestId(root, 'task-detail-target-inc')?.props.onClick?.();
    root = render(props);
    expect(textOf(findByTestId(root, 'task-detail-target-value'))).toBe('3');
    expect(findByTestId(root, 'task-detail-save')?.props.disabled).toBe(false);
  });

  it('focuses subject and message inputs when opening embedded edit and message forms', async () => {
    const focus = vi.fn();
    const getElementById = vi.fn(() => ({ focus }));
    vi.stubGlobal('document', { getElementById });

    const render = await loadDialog();
    const send = vi.fn();
    const onClose = vi.fn();
    const task: WebTask = {
      id: 9,
      subject: 'Check focus',
      status: 'in_progress',
      blockedBy: [],
      delegation: { agent: 'worker', identity: 'wren-worker-1', state: 'running', runId: 'run-9' },
    };
    const embeddedProps = { task, tasks: [task], sessionId: 's1', mode: 'view', embedded: true, send, onClose };

    // Embedded view mode does not focus any input.
    let root = render(embeddedProps);
    effects.forEach((cb) => cb());
    expect(getElementById).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    // Embedded edit mode focuses the subject input.
    findByTestId(root, 'task-detail-open-edit')?.props.onClick?.();
    root = render(embeddedProps);
    effects.forEach((cb) => cb());
    const subjectInput = findByTestId(root, 'task-detail-subject-input')!;
    expect(getElementById).toHaveBeenLastCalledWith(subjectInput.props.id);
    expect(focus).toHaveBeenCalledTimes(1);

    // Returning to view and opening message mode focuses the message textarea.
    findByTestId(root, 'task-detail-cancel')?.props.onClick?.();
    root = render(embeddedProps);
    findByTestId(root, 'task-detail-open-message')?.props.onClick?.();
    root = render(embeddedProps);
    effects.forEach((cb) => cb());
    const messageInput = findByTestId(root, 'task-detail-message-input')!;
    expect(getElementById).toHaveBeenLastCalledWith(messageInput.props.id);
    expect(focus).toHaveBeenCalledTimes(2);

    // Non-embedded mode relies on DialogContent onOpenAutoFocus, not the embedded effect.
    const renderStandalone = await loadDialog();
    getElementById.mockClear();
    focus.mockClear();
    renderStandalone({ ...embeddedProps, embedded: false, mode: 'edit' });
    effects.forEach((cb) => cb());
    expect(getElementById).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });
});
