import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { RunWorktreeToolSchema } from '../../../src/schemas/runWorktreeTool';
import { createWorktreeApprovalPolicies, pinUnapprovedPrune } from '../../../src/services/worktreeApproval';
import type { PrunePlan } from '../../../src/services/worktreeNaming';
import type { WorktreeClosePreview } from '../../../src/services/worktreeOperations';
import { WORKTREE_RECORD_VERSION, type WorktreeRecord } from '../../../src/types/worktreeRegistry';

const RECORD: WorktreeRecord = {
  version: WORKTREE_RECORD_VERSION,
  id: 'wt1',
  branch: 'feature',
  baseRef: 'origin/main',
  path: '/tmp/wt1',
  repositoryRoot: '/repo',
  sessionId: 'child-session',
  parentSessionId: 'me',
  status: 'running',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const PINS = { expectedDirtyDigest: 'digest', expectedHeadSha: 'abc123', expectedSessionId: 'none' };

function policies(preview: Partial<WorktreeClosePreview> = {}, plan: Partial<PrunePlan> = {}) {
  const operations = {
    inspectClose: vi.fn(async () => ({
      record: RECORD,
      dirtyFiles: [],
      stopsUnownedSession: false,
      pins: PINS,
      ...preview,
    })),
    previewPrune: vi.fn(async () => ({
      remove: [],
      forget: [],
      keptDirty: [],
      keptUnknown: [],
      untracked: [],
      keptBranches: [],
      ...plan,
    })),
  };
  return {
    operations,
    ...createWorktreeApprovalPolicies({ operations, context: () => ({ cwd: '/repo', sessionId: 'me' }) }),
  };
}

const ctx = (...args: unknown[]) => ({ arguments: args });

describe('worktree approval policies', () => {
  it('lets an owned, unforced close run without asking', async () => {
    const { namespace, tool } = policies();
    expect(await namespace.close.applies?.(undefined, ctx('wt1'))).toBe(false);
    expect(await tool.applies?.({ action: 'close_worktree', id: 'wt1' })).toBe(false);
    expect(await namespace.close.applies?.(undefined, ctx(3))).toBe(false);
    expect(await tool.applies?.({ action: 'list' })).toBe(false);
  });

  it('asks before a forced close, or one that stops a live session the caller does not own', async () => {
    expect(await policies().namespace.close.applies?.(undefined, ctx('wt1', { force: true }))).toBe(true);
    const unowned = policies({ stopsUnownedSession: true, pins: { ...PINS, expectedSessionId: 'child-session' } });
    expect(await unowned.tool.applies?.({ action: 'close_worktree', id: 'wt1' })).toBe(true);

    const [id, pinned] = await unowned.namespace.close.resolve!(['wt1', {}]);
    expect(id).toBe('wt1');
    expect(pinned).toMatchObject({ ...PINS, expectedSessionId: 'child-session' });
    const card = await unowned.namespace.close.describe(undefined, ctx(id, pinned));
    expect(card).toMatchObject({ source: 'Git', title: 'Close worktree' });
    expect(card.summary).toContain('child-session');
  });

  it('lists the dirty files a force discards, capped with a count of what was cut', async () => {
    const files = Array.from({ length: 5000 }, (_, index) => `src/${'deep/'.repeat(4)}file-${String(index)}.ts`);
    const { tool } = policies({ dirtyFiles: files });
    const [pinned] = await tool.resolve!([{ action: 'close_worktree', id: 'wt1', force: true }]);
    const card = await tool.describe(pinned);
    expect(card.content).toMatch(/\+\d+ more$/u);
    expect(card.details).toContainEqual({ label: 'Uncommitted', value: '5000 uncommitted file(s)' });
    const unknown = policies({ dirtyFiles: undefined, pins: { ...PINS, expectedDirtyDigest: 'unknown' } });
    const [unread] = await unknown.tool.resolve!([{ action: 'close_worktree', id: 'wt1', force: true }]);
    expect((await unknown.tool.describe(unread)).content).toContain('.env');
  });

  it('asks before a prune only when it destroys something, and pins the plan', async () => {
    expect(await policies().namespace.prune.applies?.(undefined, ctx({}))).toBe(false);
    const busy = policies({}, { remove: [RECORD], forget: [{ ...RECORD, id: 'wt0' }] });
    expect(await busy.namespace.prune.applies?.(undefined, ctx({ dryRun: true }))).toBe(false);
    expect(await busy.tool.applies?.({ action: 'prune' })).toBe(true);
    const [pinned] = await busy.namespace.prune.resolve!([undefined]);
    expect(pinned).toMatchObject({ expectedIds: ['wt0', 'wt1'] });
    expect(await busy.namespace.prune.describe(undefined, ctx(pinned))).toMatchObject({ title: 'Prune worktrees' });
  });

  // The host replays the saved arguments against the tool schema, so what resolve pins must still validate.
  it('pins tool arguments the run_worktree schema still accepts', async () => {
    const busy = policies({}, { remove: [RECORD] });
    const [close] = await busy.tool.resolve!([{ action: 'close_worktree', id: 'wt1', force: true }]);
    const [prune] = await busy.tool.resolve!([{ action: 'prune' }]);
    expect(Check(RunWorktreeToolSchema, close)).toBe(true);
    expect(Check(RunWorktreeToolSchema, prune)).toBe(true);
  });

  it('refuses to draw a card without the preview resolve saved', () => {
    expect(() => policies().tool.describe({ action: 'prune' })).toThrow('approval preview is missing');
  });
});

describe('pinUnapprovedPrune', () => {
  it('pins only a destructive prune that carries no approved plan', () => {
    expect(pinUnapprovedPrune({ action: 'prune' })).toEqual({ action: 'prune', expectedIds: [] });
    expect(pinUnapprovedPrune({ action: 'prune', dryRun: true })).toEqual({ action: 'prune', dryRun: true });
    expect(pinUnapprovedPrune({ action: 'prune', expectedIds: ['a'] })).toEqual({
      action: 'prune',
      expectedIds: ['a'],
    });
    expect(pinUnapprovedPrune({ action: 'list' })).toEqual({ action: 'list' });
  });
});
