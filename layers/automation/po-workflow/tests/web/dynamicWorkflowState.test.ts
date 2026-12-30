import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RUNNING_WORKFLOW } from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import { parseWorkflowSnapshot } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowState';
import {
  dynamicWorkflows as webStore,
  dynamicWorkflowRunsChannel as webChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore';
import {
  dynamicWorkflows as nativeStore,
  dynamicWorkflowRunsChannel as nativeChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore.native';
import type { DynamicWorkflowSnapshot } from '../../src/types/dynamicWorkflow';

function snapshot(revision = 1, sessionId = 'session'): DynamicWorkflowSnapshot {
  return { version: 1, revision, sessionId, runs: [structuredClone(RUNNING_WORKFLOW)] };
}

beforeEach(() => {
  webStore.reset();
  nativeStore.reset();
});

for (const [name, store, channel] of [
  ['web', webStore, webChannel],
  ['native', nativeStore, nativeChannel],
] as const) {
  describe(`${name} workflow snapshots`, () => {
    it('keeps a stable empty selector, accepts newer revisions and retains last update through a gap', () => {
      expect(store.select(store.store.state, null)).toBeNull();
      expect(store.select(store.store.state, 'missing')).toBeNull();
      const listener = vi.fn();
      const sub = store.store.subscribe(listener);
      const first = snapshot();
      expect(channel.parse(first)).toEqual(first);
      channel.apply('session', first);
      expect(store.select(store.store.state, 'session')).toBe(first);
      const calls = listener.mock.calls.length;
      channel.apply('session', snapshot(0));
      channel.apply('session', snapshot(1));
      channel.apply('session', snapshot(2, 'other'));
      expect(listener).toHaveBeenCalledTimes(calls);
      expect(store.select(store.store.state, 'session')).toBe(first);
      channel.apply('other', snapshot(0, 'other'));
      expect(store.select(store.store.state, 'other')?.revision).toBe(0);
      channel.apply('session', snapshot(2));
      expect(store.select(store.store.state, 'session')?.revision).toBe(2);
      channel.drop('session');
      expect(store.select(store.store.state, 'session')).toBeNull();
      expect(store.select(store.store.state, 'other')?.revision).toBe(0);
      sub.unsubscribe();
    });
  });
}

describe('workflow wire validation', () => {
  it('admits idle, every run outcome, grouped phase shapes and terminal child refs', () => {
    expect(parseWorkflowSnapshot({ ...snapshot(), runs: [] })?.runs).toEqual([]);
    for (const state of ['pending', 'running', 'completed', 'failed', 'stopped', 'skipped'] as const) {
      const value = snapshot();
      value.runs[0]!.status = state;
      value.runs[0]!.executionStatus = state;
      value.runs[0]!.error = 'Reported reason';
      value.runs[0]!.finishedAt = 10;
      value.runs[0]!.groups[0]!.concurrency = 3;
      expect(parseWorkflowSnapshot(value)).toBe(value);
    }
  });

  it('accepts additive edge unlinked agents and refuses malformed entries', () => {
    const value = { ...snapshot(), unlinkedAgents: [{ runId: 'child', status: 'running' }] };
    expect(parseWorkflowSnapshot(value)).toBe(value);
    for (const unlinkedAgents of [
      null,
      {},
      [null],
      [{ runId: 'child', session: false, status: 'running' }],
      [{ runId: 'child', session: 'true', status: 'running' }],
      [{ runId: '', status: 'running' }],
      [{ runId: 'child', status: 'pending' }],
      Array.from({ length: 1001 }, () => ({ runId: 'child', status: 'completed' })),
    ]) {
      expect(parseWorkflowSnapshot({ ...snapshot(), unlinkedAgents })).toBeNull();
    }
  });

  it('rejects malformed fields at every displayed level rather than crashing the view', () => {
    for (const value of [
      null,
      [],
      {},
      { ...snapshot(), version: 2 },
      { ...snapshot(), revision: -1 },
      { ...snapshot(), revision: NaN },
      { ...snapshot(), revision: 1.5 },
      { ...snapshot(), sessionId: 3 },
      { ...snapshot(), runs: null },
    ])
      expect(parseWorkflowSnapshot(value)).toBeNull();
    const cases: Array<(value: DynamicWorkflowSnapshot) => void> = [
      (v) => {
        Reflect.set(v.runs[0]!, 'key', null);
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'label', 1);
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'workflowId', null);
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'status', 'unknown');
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'executionStatus', 'unknown');
      },
      (v) => {
        v.runs[0]!.startedAt = Infinity;
      },
      (v) => {
        v.runs[0]!.finishedAt = NaN;
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'error', false);
      },
      (v) => {
        Reflect.set(v.runs[0]!.shape, 'kind', 'unknown');
      },
      (v) => {
        Reflect.set(v.runs[0]!.shape, 'children', [{}]);
      },
      (v) => {
        Reflect.set(v.runs[0]!, 'groups', {});
      },
      (v) => {
        v.runs[0]!.groups[0]!.total = -1;
      },
      (v) => {
        v.runs[0]!.groups[0]!.concurrency = 0;
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!, 'truncated', null);
      },
      (v) => {
        v.runs[0]!.groups[0]!.counts.running = -1;
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!, 'counts', null);
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!, 'items', [{}]);
      },
      (v) => {
        v.runs[0]!.groups[0]!.items[0]!.index = -1;
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!.items[0]!, 'phases', [null]);
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!.items[0]!.phases[0]!, 'agents', [null]);
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!.items[0]!.phases[0]!, 'agents', [{ runId: '', status: 'running' }]);
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!.items[0]!.phases[0]!, 'agents', [{ runId: 'child', status: 'pending' }]);
      },
      (v) => {
        Reflect.set(v.runs[0]!.groups[0]!.items[0]!.phases[0]!, 'agents', [{ runId: 'child', status: 'skipped' }]);
      },
    ];
    for (const mutate of cases) {
      const value = snapshot();
      mutate(value);
      expect(parseWorkflowSnapshot(value)).toBeNull();
    }
    const cyclic = snapshot();
    cyclic.runs[0]!.shape.children.push(cyclic.runs[0]!.shape);
    expect(parseWorkflowSnapshot(cyclic)).toBeNull();
  });
});
