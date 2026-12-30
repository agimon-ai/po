import { describe, expect, it } from 'vitest';

import {
  deriveBlocks,
  detectCycle,
  isBlocked,
  isTaskListComplete,
  unresolvedBlockers,
} from '../src/exports/storeTaskGraph';
import type { Task } from '../src/exports/storeTypes';
import { activeOrder } from '../src/models/taskGraph';

function task(id: number, status: Task['status'], blockedBy?: number[]): Task {
  return { id, subject: `task-${id}`, status, ...(blockedBy ? { blockedBy } : {}) };
}

describe('isTaskListComplete', () => {
  it('requires at least one visible task and every visible task completed', () => {
    expect(isTaskListComplete([])).toBe(false);
    expect(isTaskListComplete([task(1, 'deleted')])).toBe(false);
    expect(isTaskListComplete([task(1, 'completed'), task(2, 'deleted')])).toBe(true);
    expect(isTaskListComplete([task(1, 'completed'), task(2, 'pending')])).toBe(false);
  });

  it('ignores standing work, which never finishes', () => {
    const routine: Task = {
      ...task(2, 'pending'),
      timebox: { window: '1d', target: 1, anchor: '2026-01-01T00:00:00.000Z', zone: 'UTC' },
    };
    expect(isTaskListComplete([task(1, 'completed'), routine])).toBe(true);
    expect(isTaskListComplete([routine])).toBe(false);
  });
});

describe('detectCycle', () => {
  it('accepts a chain with no cycle', () => {
    const tasks = [task(1, 'pending'), task(2, 'pending', [1])];

    expect(detectCycle(tasks, 3, [])).toBe(false);
  });

  it('detects a cycle introduced by the proposed edge', () => {
    const tasks = [task(1, 'pending', [2]), task(2, 'pending')];

    expect(detectCycle(tasks, 2, [1])).toBe(true);
  });

  it('detects a cycle that already exists in the graph', () => {
    const tasks = [task(1, 'pending', [2]), task(2, 'pending', [1])];

    expect(detectCycle(tasks, 1, [])).toBe(true);
  });
});

describe('deriveBlocks', () => {
  it('inverts the dependency edges', () => {
    const tasks = [task(1, 'pending'), task(2, 'pending', [1]), task(3, 'pending', [1])];

    expect(deriveBlocks(tasks).get(1)).toEqual([2, 3]);
  });

  it('returns an empty map when nothing is blocked', () => {
    expect(deriveBlocks([task(1, 'pending')]).size).toBe(0);
  });
});

describe('unresolvedBlockers', () => {
  it('treats completed and deleted blockers as resolved', () => {
    const tasks = [task(1, 'completed'), task(2, 'deleted'), task(3, 'pending')];
    const dependent = task(4, 'pending', [1, 2, 3]);

    expect(unresolvedBlockers([...tasks, dependent], dependent)).toEqual([3]);
  });

  it('keeps a failed blocker unresolved so dependents stay blocked', () => {
    const blocker = task(1, 'failed');
    const dependent = task(2, 'pending', [1]);

    expect(unresolvedBlockers([blocker, dependent], dependent)).toEqual([1]);
    expect(isBlocked([blocker, dependent], dependent)).toBe(true);
  });

  it('ignores dangling references to tasks that no longer exist', () => {
    const dependent = task(2, 'pending', [99]);

    expect(unresolvedBlockers([dependent], dependent)).toEqual([]);
    expect(isBlocked([dependent], dependent)).toBe(false);
  });
});

describe('activeOrder frontier', () => {
  it('orders working, ready and blocking failed, next dependents, other failed, then deeper blocked work', () => {
    const tasks: Task[] = [
      task(1, 'completed'),
      task(2, 'pending', [9]),
      task(3, 'pending', [2]),
      task(4, 'failed'),
      task(5, 'pending'),
      task(6, 'failed'),
      task(7, 'pending', [6]),
      task(8, 'pending', [1]),
      task(9, 'in_progress'),
      task(10, 'pending', [3]),
      task(11, 'pending', [12]),
      task(12, 'pending', [11]),
    ];
    const graph = activeOrder(tasks, Date.parse('2026-01-01T00:00:00Z'));
    // #9 works; #6 blocks #7 and leads the ready tier on unblocksCount; #5 and #8 are ready;
    // #2 waits on working #9 and #7 on ready #6; #4 is other failed; #3, #10 and the #11/#12 cycle are deeper.
    expect(graph.ids).toEqual([9, 6, 5, 8, 2, 7, 4, 3, 10, 11, 12]);
    expect(graph.meta.get(5)).toMatchObject({ ready: true, next: false, unblocksCount: 0 });
    expect(graph.meta.get(6)).toMatchObject({ ready: false, tier: 1, unblocksCount: 1 });
    expect(graph.meta.get(2)).toMatchObject({ next: true, unblocksCount: 2 });
    expect(graph.meta.get(3)).toMatchObject({ tier: 4, next: false });
  });
});
