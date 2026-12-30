import { describe, expect, it, vi } from 'vitest';

import webGroup from '../src/extensions/workspaces/sessions/(frontend)/activity-group/tasks.web';
import { tasks, tasksChannel } from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore';
import {
  tasks as nativeTasks,
  tasksChannel as nativeChannel,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore.native';
import type { createTaskNavigation } from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/taskNavigation';
import leader from '../src/extensions/workspaces/sessions/(frontend)/leader/list.web';

vi.mock('@agimon-ai/po-native-components', () => ({ TaskIcon: 'TaskIcon' }));
const effects: Array<() => () => void> = [];
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (factory: () => unknown) => factory(),
  useEffect: (effect: () => () => void) => effects.push(effect),
}));

// Native UI modules belong to the native TS project, not the server test project.
const nativePath = new URL(
  '../src/extensions/workspaces/sessions/(frontend)/activity-group/tasks.native.ts',
  import.meta.url,
);
const { default: nativeGroup }: { default: typeof webGroup } = await import(/* @vite-ignore */ nativePath.href);

describe.each([
  { platform: 'web', group: webGroup, store: tasks, channel: tasksChannel },
  { platform: 'native', group: nativeGroup, store: nativeTasks, channel: nativeChannel },
])('$platform Tasks launcher', ({ group, store, channel }) => {
  it('hands a return stack to a fresh panel only in the owning session', () => {
    const first = group.transientTab!();
    expect(first.activityOwner).toEqual({ name: 'tasks', factory: group.transientTab });
    function render(tab: typeof first, sessionId: string) {
      const panel = tab.panel as (input: unknown) => { props: { value: ReturnType<typeof createTaskNavigation> } };
      return panel({ sessionId, renderSlot: vi.fn() }).props.value;
    }
    first.onOpen!('s');
    const nav = render(first, 's');
    nav.push({ kind: 'recurring' });
    nav.push({ kind: 'detail', taskId: 8 });
    const snapshot = nav.returnTab().handoffState!();
    const next = group.restoreTransientTab!(snapshot);
    expect(next.panel).not.toBe(first.panel);
    expect(render(next, 's').snapshot()).toEqual(nav.snapshot());
    next.onOpen!('s');
    const restored = render(next, 's');
    expect(restored.returnTab()).toBe(next);
    expect(restored.snapshot()).toEqual(nav.snapshot());
    const foreign = group.restoreTransientTab!(snapshot);
    foreign.onOpen!('other');
    expect(render(foreign, 'other').snapshot()).toEqual([{ kind: 'list' }]);
    const invalid = group.restoreTransientTab!({ sessionId: 's', stack: [{ kind: 'detail' }] });
    expect(render(invalid, 's').snapshot()).toEqual([{ kind: 'list' }]);
  });
  it('hides only confirmed empty, never confuses finished or off-page work with empty', () => {
    store.reset();
    const visible = () => group.visibility!.isVisible('s');
    const active = () => group.activeSource!.isActive('s');
    expect(visible()).toBe(true);
    channel.apply('s', { rev: 1, tasks: [] });
    expect(visible()).toBe(false);
    expect(group.visibility!.isVisible('other')).toBe(true);
    store.update('s', (state) => ({ ...state, refreshError: 'unavailable' }));
    expect(visible()).toBe(true);
    channel.apply('s', { rev: 2, tasks: [{ id: 1, subject: 'done', status: 'completed', blockedBy: [] }] });
    expect(visible()).toBe(true);
    expect(active()).toBe(false);
    channel.apply('s', {
      rev: 3,
      tasks: [],
      summary: {
        total: 1,
        inProgress: 1,
        completed: 0,
        pending: 0,
        waiting: 0,
        failed: 0,
        recurring: 0,
        runningDelegations: 1,
      },
    });
    expect(visible()).toBe(true);
    expect(active()).toBe(true);
    store.reset();
  });
  it('holds task_graph for the mounted session and releases on dismissal', () => {
    const tab = group.transientTab!();
    const release = vi.fn();
    const holdSessionChannelTypes = vi.fn(() => release);
    const panel = tab.panel as (input: unknown) => unknown;
    const renderSlot = vi.fn();
    effects.length = 0;
    panel({ sessionId: 's', holdSessionChannelTypes, renderSlot });
    const dismiss = effects[0]!();
    expect(holdSessionChannelTypes).toHaveBeenCalledWith('s', ['task_graph']);
    expect(renderSlot).toHaveBeenCalledWith('activity.tasks');
    expect(release).not.toHaveBeenCalled();
    dismiss();
    expect(release).toHaveBeenCalledOnce();
  });
});
it('SPC t l launches the same tab as the group heading', () => {
  expect(leader.path.map((entry) => entry.key).join(' ')).toBe(webGroup.keys);
  const openTransientTab = vi.fn();
  if ('run' in leader) leader.run({ sessionId: 's', openTab: vi.fn(), openTransientTab, sendSessionFrame: vi.fn() });
  const groupTab = webGroup.transientTab!();
  expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: groupTab.id, label: groupTab.label }));
  const renderSlot = vi.fn();
  const props = { sessionId: 's', renderSlot };
  const panel = openTransientTab.mock.calls[0]![0].panel;
  openTransientTab.mock.calls[0]![0].onOpen('s');
  const nav = panel(props).props.value;
  expect(nav.snapshot()).toEqual([{ kind: 'list' }]);
  nav.push({ kind: 'detail', taskId: 7 });
  expect(panel({ ...props, surfaceVisible: false })).toBeNull();
  expect(nav.returnTab().panel(props).props.value.snapshot()).toEqual([
    { kind: 'list' },
    { kind: 'detail', taskId: 7 },
  ]);
  expect(panel({ ...props, sessionId: 'other' }).props.value.snapshot()).toEqual([{ kind: 'list' }]);
});
