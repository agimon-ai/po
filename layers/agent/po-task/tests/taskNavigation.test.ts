import type { TransientTab } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import { createTaskNavigation } from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/taskNavigation';

describe('task navigation', () => {
  const tab: TransientTab = { id: 'tasks', label: 'Tasks', panel: () => null };
  it('restores the exact list and dependency origins and collapses cycles', () => {
    const nav = createTaskNavigation('session', { kind: 'list' }, () => tab);
    const listener = vi.fn();
    const unsubscribe = nav.subscribe(listener);
    nav.update({ expanded: ['completed'], offset: 130, focus: 'task-13' });
    nav.push({ kind: 'detail', taskId: 13 });
    nav.update({ offset: 30, focus: 'blocker-8' });
    nav.push({ kind: 'detail', taskId: 8 });
    expect(nav.returnTab()).toBe(tab);
    nav.push({ kind: 'detail', taskId: 13 });
    expect(nav.snapshot()).toEqual([
      { kind: 'list', expanded: ['completed'], offset: 130, focus: 'task-13' },
      { kind: 'detail', taskId: 13, offset: 30, focus: 'blocker-8' },
    ]);
    unsubscribe();
    expect(nav.back()).toBe(true);
    expect(nav.back()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(5);
  });
  it('does not share routes between sessions or resurrect an old detail on another launch', () => {
    const first = createTaskNavigation('a', { kind: 'detail', taskId: 9 }, () => tab);
    first.push({ kind: 'runReturn', taskId: 9 });
    for (const id of ['a', 'b']) {
      const other = createTaskNavigation(id, { kind: 'list' }, () => tab);
      other.push({ kind: 'recurring' });
      expect(other.snapshot()).toEqual([{ kind: 'list' }, { kind: 'recurring' }]);
    }
    expect(first.back()).toBe(true);
    expect(first.snapshot()).toEqual([{ kind: 'detail', taskId: 9 }]);
  });
});

it('detaches both sides of a route handoff and rejects malformed stacks as a whole', () => {
  const tab = { id: 'tasks', label: 'Tasks', panel: () => null };
  const first = createTaskNavigation('s', { kind: 'history', expanded: ['done'] }, () => tab);
  first.push({ kind: 'detail', taskId: 7, focus: 'title', offset: 22 });
  const stack = first.handoffStack();
  const restored = createTaskNavigation('s', stack, () => tab);
  stack[0]!.expanded!.push('extra');
  expect(first.snapshot()[0]?.expanded).toEqual(['done']);
  expect(restored.snapshot()).toEqual(first.snapshot());
  expect(restored.back()).toBe(true);
  expect(first.snapshot()).toHaveLength(2);
  for (const invalid of [
    [],
    [{ kind: 'history' }, { kind: 'detail', taskId: -1 }],
    [{ kind: 'list', offset: Infinity }],
  ] as (typeof stack)[]) {
    expect(createTaskNavigation('s', invalid, () => tab).snapshot()).toEqual([{ kind: 'list' }]);
  }
});
