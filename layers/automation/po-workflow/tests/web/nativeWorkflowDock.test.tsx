import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Small hook recorder for callback/state contracts only, not React Native or device evidence.
type Frame = {
  slots: unknown[];
  cursor: number;
  effects: Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>;
  pending: (() => void)[];
  dirty: boolean;
};
const hooks = vi.hoisted(() => ({ current: undefined as Frame | undefined }));
const api = vi.hoisted(() => ({ steer: vi.fn(), stop: vi.fn(), remove: vi.fn() }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const frame = hooks.current!;
    const index = frame.cursor++;
    if (!(index in frame.slots)) frame.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [
      frame.slots[index],
      (next: unknown) => {
        const value = typeof next === 'function' ? next(frame.slots[index]) : next;
        if (!Object.is(value, frame.slots[index])) {
          frame.slots[index] = value;
          frame.dirty = true;
        }
      },
    ];
  },
  useRef: (initial: unknown) => {
    const frame = hooks.current!;
    const index = frame.cursor++;
    if (!(index in frame.slots)) frame.slots[index] = { current: initial };
    return frame.slots[index];
  },
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const frame = hooks.current!;
    const index = frame.cursor++;
    const previous = frame.effects.get(index);
    if (
      previous &&
      deps &&
      previous.deps?.length === deps.length &&
      deps.every((value, i) => Object.is(value, previous.deps![i]))
    )
      return;
    frame.pending.push(() => {
      previous?.cleanup?.();
      const cleanup = effect();
      frame.effects.set(index, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined });
    });
  },
  useMemo: (read: () => unknown) => read(),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('react-native', () => ({
  Text: 'Text',
  View: 'View',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  FlatList: 'FlatList',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: (_target, key) => key }) },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  ...Object.fromEntries(
    [
      'Badge',
      'Button',
      'CodeBlock',
      'Input',
      'Label',
      'ListRow',
      'LoadingState',
      'Markdown',
      'SegmentedControl',
      'Select',
      'Sheet',
      'SheetBody',
      'SheetContent',
      'SheetHeader',
      'SheetTitle',
      'Switch',
      'Textarea',
      'ChevronDownIcon',
      'ChevronRightIcon',
      'Dot',
      'EmptyState',
      'FileIcon',
      'FolderIcon',
      'SheetList',
      'StatusBadge',
      'SearchIcon',
      'WorkflowIcon',
    ].map((name) => [name, name]),
  ),
  fontOf: () => '',
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/StepDynamicRuns.native', () => ({
  StepDynamicRuns: 'StepDynamicRuns',
  StepDynamicRunsNote: 'StepDynamicRunsNote',
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowDuration.native', () => ({
  WorkflowDuration: 'WorkflowDuration',
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native', () => ({
  steerStep: api.steer,
  stopWorkflowRun: api.stop,
  deleteWorkflowRun: api.remove,
  ...Object.fromEntries(
    ['finiteScreenReader', 'readScreen', 'releaseControl', 'resizeRun', 'sendKeys', 'takeControl'].map((name) => [
      name,
      vi.fn(),
    ]),
  ),
}));

import dock from '../../src/extensions/workspaces/(frontend)/dock/workflow.native';
import {
  WorkflowLauncher,
  WorkflowStep,
  WorkflowRunPanel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowPanel.native';
import { catalog, openCatalog } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore.native';
import { workflowRunIdentity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowActivity';
import {
  workflows,
  focusRun,
  workflowRunsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore.native';
import {
  running,
  failed,
  paused,
  waiting,
  succeeded,
  NOW,
  SESSION_ID,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
import { WorkflowDockPanel } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/WorkflowDockPanel.native';
import {
  WorkflowDockView,
  type WorkflowDockViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/WorkflowDockView.native';
import { STEP_ACTIVITY_SCOPE, type WorkflowCatalogEntryView, type WorkflowRunView } from '../../src/types/webWorkflows';

const LIST_ROW = 'ListRow';
const SHEET_LIST = 'SheetList';
const LAUNCH_SUBMIT = 'launch-workflow-submit';
const HOST_ID = '11111111-1111-4111-8111-111111111111';
type Element = ReactElement<Record<string, unknown>>;
function mount<T>(read: () => T) {
  const frame: Frame = { slots: [], cursor: 0, effects: new Map(), pending: [], dirty: false };
  return {
    render() {
      let result: T;
      let passes = 0;
      do {
        if (++passes > 5) throw new Error('Mock render did not settle');
        hooks.current = frame;
        frame.cursor = 0;
        frame.dirty = false;
        result = read();
        for (const effect of frame.pending.splice(0)) effect();
      } while (frame.dirty);
      return result;
    },
    dispose() {
      for (const effect of frame.effects.values()) effect.cleanup?.();
    },
  };
}
function elements(node: ReactNode): Element[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return [];
    if (typeof child.type === 'function')
      return elements((child.type as (props: Record<string, unknown>) => ReactNode)(child.props));
    const list = child.type === 'FlatList' || child.type === SHEET_LIST;
    const props = child.props;
    const data = (props.data ?? []) as unknown[];
    const rows = list
      ? data.map((item, index) =>
          (props.renderItem as (value: { item: unknown; index: number }) => ReactNode)({ item, index }),
        )
      : [];
    return [
      child,
      ...elements(props.children as ReactNode),
      ...(list
        ? elements([
            props.ListHeaderComponent as ReactNode,
            ...rows,
            props.ListFooterComponent as ReactNode,
            data.length ? undefined : (props.ListEmptyComponent as ReactNode),
          ])
        : []),
    ];
  });
}
function text(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? text(child.props.children)
        : typeof child === 'string' || typeof child === 'number'
          ? String(child)
          : '',
    )
    .join('')
    .trim();
}
function button(nodes: Element[], label: string): Element {
  const result = nodes.find((node) => node.type === 'Button' && text(node.props.children as ReactNode) === label);
  if (!result) throw new Error(`Missing button ${label}`);
  return result;
}
function press(node: Element) {
  (node.props.onPress as () => void)();
}
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
const props = () => ({
  ...slotPropsFixture({ sessionId: SESSION_ID }).props,
  openTransientTab: vi.fn(),
  closeTransientTab: vi.fn(),
  sendSessionFrame: vi.fn(),
});
const publish = (runs: WorkflowRunView[]) => workflowRunsChannel.apply(SESSION_ID, { runs });
const viewProps = (overrides: Partial<WorkflowDockViewProps> = {}): WorkflowDockViewProps => ({
  run: running,
  runs: [running, failed, paused, succeeded],
  now: NOW,
  onSelectRun: vi.fn(),
  onOpenStep: vi.fn(),
  onStop: vi.fn(),
  onDelete: vi.fn(),
  onLaunch: vi.fn(),
  ...overrides,
});

beforeEach(() => {
  workflows.reset();
  catalog.reset();
  vi.clearAllMocks();
  api.stop.mockReset().mockResolvedValue({});
  api.remove.mockReset().mockResolvedValue({});
});

describe('native Workflow dock contracts', () => {
  it('uses the web ownership gate, reacts to arrivals/removals and releases its listener', () => {
    expect(dock).toMatchObject({ id: 'workflow', label: 'Workflow', order: 20, ownsScroll: true });
    expect(dock.visibility!.isVisible(null)).toBe(false);
    expect(dock.visibility!.isVisible(SESSION_ID)).toBe(false);
    const listener = vi.fn();
    const unsubscribe = dock.visibility!.subscribe(listener);
    publish([{ ...running, ownerSessionId: 'remote' }]);
    expect(dock.visibility!.isVisible(SESSION_ID)).toBe(false);
    publish([running]);
    expect(dock.visibility!.isVisible(SESSION_ID)).toBe(true);
    publish([{ ...running, ownerSessionId: undefined }]);
    expect(dock.visibility!.isVisible(SESSION_ID)).toBe(true);
    publish([]);
    expect(dock.visibility!.isVisible(SESSION_ID)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
    publish([running]);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('filters the picker to owned runs, falls back from foreign focus and selects in place', () => {
    const foreign = { ...failed, ownerSessionId: 'remote' };
    const second = { ...succeeded, ownerSessionId: SESSION_ID };
    publish([foreign, running, second]);
    focusRun(SESSION_ID, workflowRunIdentity(foreign));
    const slot = props();
    const render = mount(() => WorkflowDockPanel({ ...slot, dockHeader: 'Host tabs' }));
    const panel = render.render();
    expect(panel.props.run).toBe(running);
    expect(panel.props.runs).toEqual([running, second]);
    expect(panel.props.sheet).toBe(true);
    expect(panel.props.dockHeader).toBe('Host tabs');
    panel.props.onSelectRun(foreign);
    expect(workflows.select(workflows.store.state, SESSION_ID).focusedRun).toBe(workflowRunIdentity(foreign));
    panel.props.onSelectRun(second);
    const next = render.render();
    expect(next.props.run).toBe(second);
    expect(next.key).not.toBe(panel.key);
    expect(slot.openTransientTab).not.toHaveBeenCalled();
    publish([running]);
    expect(render.render().props.run).toBe(running);
  });

  it('refuses pending/unknown steps, opens an agent step as its own session, and keeps owner scope for tabs', () => {
    const navigating = { ...props(), openSession: vi.fn() };
    const opener = mount(() =>
      WorkflowRunPanel({ ...navigating, run: running, runs: [running], onSelectRun: vi.fn() }),
    );
    (opener.render().props as WorkflowDockViewProps).onOpenStep('build', 'edit token.ts');
    expect(navigating.openSession).toHaveBeenCalledWith('step-1');
    expect(navigating.openTransientTab).not.toHaveBeenCalled();
    opener.dispose();
    // A host without session navigation keeps the step tab, which still reads as the run's owner.
    const slot = { ...props(), openSession: undefined };
    const panel = mount(() => WorkflowRunPanel({ ...slot, run: running, runs: [running], onSelectRun: vi.fn() }));
    const result = panel.render().props as WorkflowDockViewProps;
    result.onOpenStep('test', 'unit tests');
    result.onOpenStep('absent', 'none');
    result.onOpenStep('build', 'none');
    expect(slot.openTransientTab).not.toHaveBeenCalled();
    result.onOpenStep('build', 'edit token.ts');
    const tab = slot.openTransientTab.mock.calls[0]![0];
    expect(tab).toMatchObject({ targetSessionId: 'step-1', activityScope: STEP_ACTIVITY_SCOPE, retainComposer: false });
    const Step = tab.panel as (
      props: ReturnType<typeof slotPropsFixture>['props'],
    ) => ReactElement<{ sessionId: string }>;
    expect(Step({ ...slot, sessionId: 'child-session' }).props.sessionId).toBe(SESSION_ID);
    result.onOpenStep('build', 'typecheck');
    expect(slot.openTransientTab.mock.calls[1]![0]).toMatchObject({
      targetSessionId: undefined,
      retainComposer: false,
    });
  });

  it.each([undefined, SESSION_ID, `${HOST_ID}/${SESSION_ID}`])(
    'qualifies session refs independently of owner %s without changing the payload or pane refs',
    (ownerSessionId) => {
      const viewer = `${HOST_ID}/${SESSION_ID}`;
      const input = { ...running, ownerSessionId };
      const original = structuredClone(input);
      workflowRunsChannel.apply(viewer, { runs: [input] });
      const normalized = workflows.select(workflows.store.state, viewer).runs[0]!;
      const steps = normalized.jobs.find((job) => job.name === 'build')!.steps;
      expect(steps.find((step) => step.name === 'edit token.ts')!.ref).toEqual({
        kind: 'session',
        id: `${HOST_ID}/step-1`,
      });
      expect(steps.find((step) => step.name === 'typecheck')!.ref).toBe(
        input.jobs.find((job) => job.name === 'build')!.steps.find((step) => step.name === 'typecheck')!.ref,
      );
      expect(normalized.ownerSessionId).toBe(ownerSessionId === undefined ? undefined : viewer);
      workflowRunsChannel.apply(viewer, { runs: [normalized] });
      expect(workflows.select(workflows.store.state, viewer).runs).toEqual([normalized]);
      expect(input).toEqual(original);
    },
  );

  it('uses the host child renderer and exact owner generation even when the step is read-only', async () => {
    const run = { ...running, ownerSessionId: SESSION_ID, runId: 'generation-1' };
    publish([run]);
    const status = {
      authorization: 'interactive',
      authGeneration: 'one',
      connection: 'connected',
      freshness: 'live',
    } as const;
    let canRead = true;
    const renderChildConversation = vi.fn((_spec: import('@agimon-ai/po-core/native').ChildConversationSpec) => null);
    const slot = {
      ...props(),
      canInteract: false,
      renderChildConversation,
      ownerLiveStatus: status,
      renderSessionTranscript: vi.fn(),
      renderRunnerTerminal: vi.fn(),
    };
    const controller = mount(() =>
      WorkflowStep({
        ...slot,
        workspace: run.workspace,
        runKey: run.routeKey ?? run.runKey,
        job: 'build',
        step: 'edit token.ts',
        tabId: 'test-tab',
        resolveSessionLiveStatus: (id) =>
          id === SESSION_ID ? status : { ...status, authorization: canRead ? 'read-only' : 'denied' },
      }),
    );
    controller.render();
    const spec = renderChildConversation.mock.calls.at(-1)![0];
    expect(spec.source).toEqual({ kind: 'session', sessionId: 'step-1' });
    expect(spec.footer).toBeTruthy();
    api.steer.mockResolvedValueOnce({ error: 'ambiguous 409', status: 409 });
    expect(await spec.steer!.send('check')).toMatchObject({ status: 'unconfirmed' });
    expect(api.steer).toHaveBeenCalledWith(run.workspace, run.routeKey ?? run.runKey, 'check', SESSION_ID, 'step-1', {
      expectedRunId: 'generation-1',
    });
    expect(slot.renderSessionTranscript).not.toHaveBeenCalled();
    expect(slot.renderRunnerTerminal).not.toHaveBeenCalled();
    expect(slot.sendSessionFrame).not.toHaveBeenCalled();
    canRead = false;
    controller.render();
    expect(renderChildConversation.mock.calls.at(-1)![0].steer).toBeUndefined();
    expect(renderChildConversation.mock.calls.at(-1)![0].footer).toBeUndefined();
    controller.dispose();
  });

  it('renders a qualified step conversation through completion using the original owner scope', () => {
    const owner = `${HOST_ID}/${SESSION_ID}`;
    const child = `${HOST_ID}/step-1`;
    workflowRunsChannel.apply(owner, { runs: [running] });
    const run = workflows.select(workflows.store.state, owner).runs[0]!;
    const slot = {
      ...props(),
      // Without session navigation the agent step opens as a tab, whose screen this exercises.
      openSession: undefined,
      sessionId: owner,
      renderSessionTranscript: vi.fn(() => <span data-testid="conversation" />),
      renderRunnerTerminal: vi.fn(() => <span data-testid="terminal" />),
      retargetTransientTab: vi.fn(),
    };
    const controller = mount(() => WorkflowRunPanel({ ...slot, run, runs: [run], onSelectRun: vi.fn() }));
    const view = controller.render().props as WorkflowDockViewProps;
    view.onOpenStep('build', 'edit token.ts');
    const tab = slot.openTransientTab.mock.calls[0]![0];
    expect(tab).toMatchObject({ targetSessionId: child, retainComposer: false, presentation: 'childConversation' });
    const Step = tab.panel as (props: ReturnType<typeof slotPropsFixture>['props']) => ReactNode;
    const panel = mount(() => elements(Step({ ...slot, sessionId: child })));
    let nodes = panel.render();
    expect(slot.renderSessionTranscript).toHaveBeenLastCalledWith(child);
    expect(slot.renderRunnerTerminal).not.toHaveBeenCalled();
    expect(
      nodes.some((node) => node.type === 'Text' && text(node.props.children as ReactNode).endsWith('· Running')),
    ).toBe(true);
    expect(nodes.find((node) => node.type === 'StepDynamicRuns')!.props.stepSessionId).toBe(child);
    expect(slot.retargetTransientTab).toHaveBeenLastCalledWith(tab.id, {
      targetSessionId: child,
      retainComposer: false,
      presentation: 'childConversation',
    });

    workflowRunsChannel.apply(owner, {
      runs: [
        {
          ...running,
          stage: 'completed',
          jobs: running.jobs.map((job) => ({
            ...job,
            steps: job.steps.map((step) => ({ ...step, status: 'completed' })),
          })),
        },
      ],
    });
    nodes = panel.render();
    expect(slot.renderSessionTranscript).toHaveBeenLastCalledWith(child);
    expect(slot.renderRunnerTerminal).not.toHaveBeenCalled();
    expect(
      nodes.some((node) => node.type === 'Text' && text(node.props.children as ReactNode).endsWith('· Completed')),
    ).toBe(true);
    expect(slot.retargetTransientTab).toHaveBeenLastCalledWith(tab.id, {
      targetSessionId: child,
      retainComposer: false,
      presentation: 'childConversation',
    });
    panel.dispose();

    view.onOpenStep('build', 'typecheck');
    const terminalTab = slot.openTransientTab.mock.calls[1]![0];
    const Terminal = terminalTab.panel as typeof Step;
    const terminal = mount(() => elements(Terminal({ ...slot, sessionId: child })));
    slot.renderSessionTranscript.mockClear();
    expect(terminal.render().some((node) => node.props['data-testid'] === 'terminal')).toBe(true);
    expect(slot.renderSessionTranscript).not.toHaveBeenCalled();
    expect(slot.renderRunnerTerminal).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: `${owner}:po:${run.runKey}:pane-1` }),
    );
    expect(slot.retargetTransientTab).toHaveBeenLastCalledWith(terminalTab.id, {
      targetSessionId: null,
      retainComposer: false,
      presentation: null,
    });
    terminal.dispose();
    controller.dispose();
  });

  it('keeps an agent step on its conversation when the owner run list is empty on the tab screen', () => {
    const owner = `${HOST_ID}/${SESSION_ID}`;
    const child = `${HOST_ID}/step-1`;
    workflowRunsChannel.apply(owner, { runs: [running] });
    const run = workflows.select(workflows.store.state, owner).runs[0]!;
    const slot = {
      ...props(),
      openSession: undefined,
      sessionId: owner,
      renderSessionTranscript: vi.fn(() => <span data-testid="conversation" />),
      renderRunnerTerminal: vi.fn(() => <span data-testid="terminal" />),
      setTransientTabSession: vi.fn(),
    };
    const controller = mount(() => WorkflowRunPanel({ ...slot, run, runs: [run], onSelectRun: vi.fn() }));
    (controller.render().props as WorkflowDockViewProps).onOpenStep('build', 'edit token.ts');
    const Step = slot.openTransientTab.mock.calls[0]![0].panel as (
      props: ReturnType<typeof slotPropsFixture>['props'],
    ) => ReactNode;
    workflows.reset();
    const panel = mount(() => elements(Step({ ...slot, sessionId: child })));
    panel.render();
    expect(slot.renderSessionTranscript).toHaveBeenLastCalledWith(child);
    expect(slot.renderRunnerTerminal).not.toHaveBeenCalled();
    expect(slot.setTransientTabSession).toHaveBeenCalledWith(expect.any(String), child, false);
    panel.dispose();
    controller.dispose();
  });

  it('keeps accepted stop pending until settlement and rejects duplicate taps', async () => {
    let resolve!: (value: object) => void;
    api.stop.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    let run = { ...running, routeKey: 'routed-run' };
    const panel = mount(() => WorkflowRunPanel({ ...props(), run, runs: [run], onSelectRun: vi.fn() }));
    let view = panel.render().props as WorkflowDockViewProps;
    view.onStop();
    view.onStop();
    expect(api.stop).toHaveBeenCalledExactlyOnceWith('po', 'routed-run', SESSION_ID, { expectedRunId: running.runId });
    expect((panel.render().props as WorkflowDockViewProps).busy).toBe('stopping');
    resolve({});
    await flush();
    expect((panel.render().props as WorkflowDockViewProps).busy).toBe('stopping');
    run = { ...run, stage: 'completed', outcome: 'success' };
    view = panel.render().props as WorkflowDockViewProps;
    expect(view.busy).toBeUndefined();
    view.onStop();
    expect(api.stop).toHaveBeenCalledOnce();
  });

  it('exposes stop failures and refuses actions without a session', async () => {
    api.stop.mockRejectedValueOnce(new Error('Cannot stop this run'));
    const panel = mount(() => WorkflowRunPanel({ ...props(), run: running, runs: [running], onSelectRun: vi.fn() }));
    (panel.render().props as WorkflowDockViewProps).onStop();
    await flush();
    expect(panel.render().props).toMatchObject({ error: 'Cannot stop this run', busy: undefined });
    const missing = mount(() =>
      WorkflowRunPanel({ ...props(), sessionId: null, run: running, runs: [running], onSelectRun: vi.fn() }),
    );
    const view = missing.render().props as WorkflowDockViewProps;
    expect(view.canAct).toBe(false);
    view.onStop();
    expect(api.stop).toHaveBeenCalledOnce();
  });

  it('removes a run and closes its tab only after successful deletion, retaining failures', async () => {
    const run = { ...failed, ownerSessionId: SESSION_ID };
    publish([run, running]);
    focusRun(SESSION_ID, workflowRunIdentity(run));
    const slot = props();
    api.remove.mockResolvedValueOnce({ error: 'Not removed' });
    const panel = mount(() => WorkflowRunPanel({ ...slot, run, runs: [run, running], onSelectRun: vi.fn() }));
    (panel.render().props as WorkflowDockViewProps).onDelete();
    await flush();
    expect(workflows.select(workflows.store.state, SESSION_ID).runs).toContain(run);
    expect(slot.closeTransientTab).not.toHaveBeenCalled();
    expect(panel.render().props).toMatchObject({ error: 'Not removed', busy: undefined });
    let resolve!: (value: object) => void;
    api.remove.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    (panel.render().props as WorkflowDockViewProps).onDelete();
    expect(workflows.select(workflows.store.state, SESSION_ID).runs).toContain(run);
    resolve({});
    await flush();
    expect(workflows.select(workflows.store.state, SESSION_ID)).toMatchObject({
      runs: [running],
      focusedRun: workflowRunIdentity(running),
    });
    expect(slot.closeTransientTab).toHaveBeenCalledWith('workflows-run-po-nightly-9');
  });
  it('ignores a late stop failure once the registry has already settled the run', async () => {
    let reject!: (error: Error) => void;
    api.stop.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    let run = running;
    const panel = mount(() => WorkflowRunPanel({ ...props(), run, runs: [run], onSelectRun: vi.fn() }));
    (panel.render().props as WorkflowDockViewProps).onStop();
    run = { ...run, stage: 'completed', outcome: 'success' };
    expect((panel.render().props as WorkflowDockViewProps).busy).toBeUndefined();
    reject(new Error('Late stop error'));
    await flush();
    expect(panel.render().props).toMatchObject({ busy: undefined, error: undefined });
  });
});

describe('native Workflow view callbacks', () => {
  it.each(['picker', 'delete'] as const)('keeps %s details in one embedded sheet list', (initialMode) => {
    const panel = mount(() => elements(WorkflowDockView(viewProps({ run: failed, sheet: true, initialMode }))));
    const nodes = panel.render();
    const lists = nodes.filter((node) => node.type === SHEET_LIST);
    expect(lists).toHaveLength(1);
    expect(lists[0]!.props.embedded).toBe(true);
    expect(nodes.some((node) => node.type === 'ScrollView')).toBe(false);
    press(button(nodes, initialMode === 'picker' ? 'Done' : 'Cancel'));
    expect(button(panel.render(), 'Delete run…')).toBeDefined();
  });

  it('embeds one list with the host header, folds jobs and leaves pending steps inert', () => {
    const input = viewProps({ sheet: true, dockHeader: <span data-testid="host-tabs" /> });
    const panel = mount(() => elements(WorkflowDockView(input)));
    const nodes = panel.render();
    const list = nodes.find((node) => node.type === SHEET_LIST)!;
    expect(list.props.embedded).toBe(true);
    expect(nodes.filter((node) => node.type === SHEET_LIST)).toHaveLength(1);
    expect(nodes.some((node) => node.props['data-testid'] === 'host-tabs')).toBe(true);
    const pending = nodes.find((node) => node.type === LIST_ROW && node.props.title === 'unit tests')!;
    expect(pending.props).toMatchObject({ disabled: true, onPress: undefined });
    expect(nodes.some((node) => node.type === LIST_ROW && node.props.title === 'plan changes')).toBe(true);
    press(nodes.find((node) => node.type === 'Pressable' && node.props.accessibilityLabel === 'build, Running')!);
    expect(panel.render().some((node) => node.type === LIST_ROW && node.props.title === 'plan changes')).toBe(false);
  });

  it('filters/searches the picker, selects a run and returns from delete cancellation without deletion', () => {
    const input = viewProps({ run: failed });
    const panel = mount(() => elements(WorkflowDockView(input)));
    press(button(panel.render(), 'Switch run'));
    let nodes = panel.render();
    (nodes.find((node) => node.type === 'Input')!.props.onChangeText as (text: string) => void)('not-a-run');
    expect(panel.render().some((node) => node.type === 'EmptyState' && node.props.title === 'No matching runs')).toBe(
      true,
    );
    (panel.render().find((node) => node.type === 'Input')!.props.onChangeText as (text: string) => void)(' NIGHTLY ');
    nodes = panel.render();
    expect(nodes.filter((node) => node.type === LIST_ROW).map((node) => node.props.title)).toEqual(['nightly']);
    (nodes.find((node) => node.type === 'Input')!.props.onChangeText as (text: string) => void)('');
    press(button(panel.render(), 'Failed'));
    nodes = panel.render();
    expect(nodes.filter((node) => node.type === LIST_ROW).map((node) => node.props.title)).toEqual(['nightly']);
    press(nodes.find((node) => node.type === LIST_ROW)!);
    expect(input.onSelectRun).toHaveBeenCalledWith(failed);
    press(button(panel.render(), 'Delete run…'));
    expect(input.onDelete).not.toHaveBeenCalled();
    expect(button(panel.render(), 'Delete run')).toBeDefined();
    press(button(panel.render(), 'Cancel'));
    expect(button(panel.render(), 'Delete run…')).toBeDefined();
    expect(input.onDelete).not.toHaveBeenCalled();
  });

  it('shows a run parked on approval as a rose ask, not a failure', () => {
    const nodes = mount(() => elements(WorkflowDockView(viewProps({ run: waiting, runs: [waiting] })))).render();
    const texts = nodes.filter((node) => node.type === 'Text').map((node) => text(node.props.children as ReactNode));
    expect(texts).toEqual(
      expect.arrayContaining([
        'Waiting for your approval',
        'Step "Gate" is waiting for your approval.',
        'It carries on once you answer.',
      ]),
    );
    expect(texts).not.toContain('Run failed');
    expect(texts.some((value) => value.includes('diagnose or recover'))).toBe(false);
    const badge = nodes.find(
      (node) => node.type === 'StatusBadge' && text(node.props.children as ReactNode) === 'Waiting',
    );
    expect(badge?.props.tone).toBe('accent');
    const gate = nodes.find(
      (node) => node.type === LIST_ROW && node.props.title === 'Gate' && node.props.description === 'deploy',
    );
    expect((gate!.props.leading as Element).props.tone).toBe('magenta');
  });

  it('requires confirmation to stop a waiting run and surfaces review approval and 1-click recover CTAs', () => {
    const onStop = vi.fn();
    const onReviewApproval = vi.fn();
    const onRecover = vi.fn();
    const onOpenStep = vi.fn();
    const waitingPanel = mount(() =>
      elements(WorkflowDockView(viewProps({ run: waiting, runs: [waiting], onStop, onReviewApproval }))),
    );
    const waitingNodes = waitingPanel.render();
    expect(waitingNodes.some((node) => node.props.testID === 'delete-workflow')).toBe(false);
    press(waitingNodes.find((node) => node.props.testID === 'workflow-dock-review-approval')!);
    expect(onReviewApproval).toHaveBeenCalledOnce();
    press(waitingNodes.find((node) => node.props.testID === 'stop-workflow')!);
    expect(onStop).not.toHaveBeenCalled();
    const confirmNodes = waitingPanel.render();
    expect(confirmNodes.some((node) => text(node.props.children as ReactNode) === 'Stop waiting workflow?')).toBe(true);
    press(confirmNodes.find((node) => node.props.testID === 'stop-workflow-confirm')!);
    expect(onStop).toHaveBeenCalledOnce();

    const failedPanel = mount(() =>
      elements(WorkflowDockView(viewProps({ run: failed, runs: [failed], onRecover, onOpenStep }))),
    );
    const failedNodes = failedPanel.render();
    press(failedNodes.find((node) => node.props.testID === 'workflow-dock-recover')!);
    expect(onRecover).toHaveBeenCalledOnce();
    press(failedNodes.find((node) => node.props.testID === 'workflow-dock-inspect-failed')!);
    expect(onOpenStep).toHaveBeenCalledWith('test', 'e2e');
  });
});

describe('native catalog parse-error safety', () => {
  const entry: WorkflowCatalogEntryView = {
    path: '/workflow.yaml',
    relativePath: 'workflow.yaml',
    name: 'Review',
    description: '',
    tags: [],
    triggers: [],
    inputs: [],
    jobs: [],
    artifacts: [],
  };
  it('disables and refuses malformed catalog entries even if their row callback is invoked', () => {
    catalog.update(SESSION_ID, (current) => ({
      ...current,
      open: true,
      workflows: [{ ...entry, error: 'Invalid YAML' }],
    }));
    const slot = props();
    const panel = mount(() => elements(WorkflowLauncher(slot)));
    let nodes = panel.render();
    const row = nodes.find((node) => node.type === LIST_ROW)!;
    expect(row.props.disabled).toBe(true);
    press(row);
    nodes = panel.render();
    expect(nodes.some((node) => node.props.testID === LAUNCH_SUBMIT)).toBe(false);
    expect(slot.sendSessionFrame).not.toHaveBeenCalled();
  });

  it('refuses submission when the selected entry becomes invalid after opening', () => {
    catalog.update(SESSION_ID, (current) => ({ ...current, workflows: [entry] }));
    openCatalog(SESSION_ID);
    const slot = props();
    const panel = mount(() => elements(WorkflowLauncher(slot)));
    press(panel.render().find((node) => node.type === LIST_ROW)!);
    expect(panel.render().find((node) => node.props.testID === LAUNCH_SUBMIT)!.props.disabled).toBe(false);
    catalog.update(SESSION_ID, (current) => ({ ...current, workflows: [{ ...entry, error: 'Invalid YAML' }] }));
    const submit = panel.render().find((node) => node.props.testID === LAUNCH_SUBMIT)!;
    expect(submit.props.disabled).toBe(true);
    press(submit);
    expect(slot.sendSessionFrame).not.toHaveBeenCalled();
    expect(catalog.select(catalog.store.state, SESSION_ID).open).toBe(true);
  });

  it('shows a loading state until the first catalog lands, then the empty card', () => {
    catalog.update(SESSION_ID, (current) => ({ ...current, open: true }));
    const panel = mount(() => elements(WorkflowLauncher(props())));
    const byId = (id: string) => panel.render().find((node) => node.props.testID === id);
    expect(byId('catalog-loading')!.type).toBe('LoadingState');
    expect(byId('catalog-empty')).toBeUndefined();
    catalog.update(SESSION_ID, (current) => ({ ...current, loaded: true }));
    expect(byId('catalog-loading')).toBeUndefined();
    expect(byId('catalog-empty')!.type).toBe('EmptyState');
  });

  it('says no workflows match a filter and clears it back to the full catalog', () => {
    catalog.update(SESSION_ID, (current) => ({ ...current, open: true, workflows: [entry] }));
    const panel = mount(() => elements(WorkflowLauncher(props())));
    const noMatch = () => panel.render().find((node) => node.props.testID === 'catalog-no-match');
    expect(noMatch()).toBeUndefined();
    (panel.render().find((node) => node.type === 'Input')!.props.onChangeText as (text: string) => void)('zzz');
    expect(panel.render().some((node) => node.type === LIST_ROW)).toBe(false);
    expect(noMatch()!.type).toBe('EmptyState');
    expect(noMatch()!.props.title).toBe('No matching workflows');
    const clear = noMatch()!.props.secondaryAction as { label: string; onAction: () => void };
    expect(clear.label).toBe('Clear filter');
    clear.onAction();
    expect(panel.render().filter((node) => node.type === LIST_ROW)).toHaveLength(1);
    expect(noMatch()).toBeUndefined();
  });
});
