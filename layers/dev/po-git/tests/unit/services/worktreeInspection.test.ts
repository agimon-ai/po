import { describe, expect, it, vi } from 'vitest';

import {
  inspectAssociatedWorktrees,
  projectWorktreeAssociation,
  WORKTREE_INSPECTION_MAX_DIRTY_FILES,
  WORKTREE_INSPECTION_MAX_WORKTREES,
} from '../../../src/services/worktreeInspection';
import { WORKTREE_RECORD_VERSION, type WorktreeRecord } from '../../../src/types/worktreeRegistry';

const record = (overrides: Partial<WorktreeRecord> = {}): WorktreeRecord => ({
  version: WORKTREE_RECORD_VERSION,
  id: 'wt1',
  branch: 'feature/one',
  baseRef: 'origin/main',
  path: '/secret/abs/path/wt1',
  repositoryRoot: '/secret/repo',
  sessionId: 'child-1',
  parentSessionId: 'session-a',
  status: 'running',
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

describe('worktreeInspection', () => {
  it('classifies only parent and child records as associated', () => {
    expect(projectWorktreeAssociation({ parentSessionId: 'session-a', sessionId: 'child-1' }, 'session-a')).toBe(
      'parent',
    );
    expect(projectWorktreeAssociation({ parentSessionId: 'boss', sessionId: 'session-a' }, 'session-a')).toBe('child');
    expect(projectWorktreeAssociation({ parentSessionId: 'x', sessionId: 'y' }, 'session-a')).toBeUndefined();
  });

  it('returns only explicitly associated worktrees with restricted fields and no absolute paths', async () => {
    const operations = {
      list: vi.fn(async () => [
        record({ id: 'wt-other', sessionId: 'x', parentSessionId: 'y' }),
        record({ id: 'wt-child', sessionId: 'session-a', parentSessionId: 'parent-1' }),
        record({ id: 'wt-parent', sessionId: 'child-1', parentSessionId: 'session-a' }),
      ]),
      status: vi.fn(async (_ctx, id: string) => ({
        record: record({ id }),
        dirtyFiles: id === 'wt-parent' ? ['src/a.ts', 'src/b.ts'] : [],
      })),
    };

    const result = await inspectAssociatedWorktrees({
      sessionId: 'session-a',
      cwd: '/secret/repo',
      operations,
    });

    expect(result.available).toBe(true);
    expect(result.worktrees).toEqual([
      {
        id: 'wt-child',
        branch: 'feature/one',
        baseRef: 'origin/main',
        status: 'running',
        relationship: 'child',
        hasChanges: false,
        dirtyCount: 0,
        dirtyFiles: [],
      },
      {
        id: 'wt-parent',
        branch: 'feature/one',
        baseRef: 'origin/main',
        status: 'running',
        relationship: 'parent',
        hasChanges: true,
        dirtyCount: 2,
        dirtyFiles: ['src/a.ts', 'src/b.ts'],
      },
    ]);
    // Never queries status for unassociated worktrees.
    expect(operations.status).toHaveBeenCalledTimes(2);
    expect(operations.status).not.toHaveBeenCalledWith(expect.anything(), 'wt-other');
  });

  it('does not leak existence of an unassociated worktree id', async () => {
    const operations = {
      list: vi.fn(async () => [record({ id: 'wt-other', sessionId: 'x', parentSessionId: 'y' })]),
      status: vi.fn(),
    };
    const result = await inspectAssociatedWorktrees({
      sessionId: 'session-a',
      cwd: '/repo',
      operations,
      worktreeId: 'wt-other',
    });
    expect(result).toEqual({ available: true, worktrees: [] });
    expect(operations.status).not.toHaveBeenCalled();
  });

  it('returns unavailable when cwd is missing or repository listing fails', async () => {
    const operations = {
      list: vi.fn(async () => {
        throw new Error('not a git repository');
      }),
      status: vi.fn(),
    };
    expect(await inspectAssociatedWorktrees({ sessionId: 'session-a', operations })).toEqual({
      available: false,
      reason: 'unavailable',
      worktrees: [],
    });
    expect(await inspectAssociatedWorktrees({ sessionId: 'session-a', cwd: '/no-git', operations })).toEqual({
      available: false,
      reason: 'unavailable',
      worktrees: [],
    });
  });

  it('bounds worktree count, dirty file count, and strips control characters', async () => {
    const manyRecords = Array.from({ length: WORKTREE_INSPECTION_MAX_WORKTREES + 4 }, (_, i) =>
      record({ id: `wt-${String(i).padStart(2, '0')}` }),
    );
    const manyFiles = Array.from({ length: WORKTREE_INSPECTION_MAX_DIRTY_FILES + 5 }, (_, i) => `src/f\n${i}.ts`);
    const operations = {
      list: vi.fn(async () => manyRecords),
      status: vi.fn(async (_ctx, id: string) => ({ record: record({ id }), dirtyFiles: manyFiles })),
    };

    const result = await inspectAssociatedWorktrees({
      sessionId: 'session-a',
      cwd: '/repo',
      operations,
    });
    expect(result.available).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.worktrees).toHaveLength(WORKTREE_INSPECTION_MAX_WORKTREES);
    expect(result.worktrees[0]?.dirtyFiles).toHaveLength(WORKTREE_INSPECTION_MAX_DIRTY_FILES);
    expect(result.worktrees[0]?.dirtyFilesTruncated).toBe(true);
    expect(result.worktrees[0]?.dirtyFiles[0]).toBe('src/f 0.ts');
  });

  it('degrades gracefully when a single worktree status fails and avoids status for orphaned worktrees', async () => {
    const operations = {
      list: vi.fn(async () => [record({ id: 'wt-err' }), record({ id: 'wt-orphan', status: 'orphaned' })]),
      status: vi.fn(async () => {
        throw new Error('git status failed');
      }),
    };
    const result = await inspectAssociatedWorktrees({
      sessionId: 'session-a',
      cwd: '/repo',
      operations,
    });
    expect(result.available).toBe(true);
    expect(result.worktrees).toHaveLength(2);
    expect(operations.status).toHaveBeenCalledTimes(1);
    expect(result.worktrees[0]?.dirtyFiles).toEqual([]);
  });

  it('respects abort signal and inactive guard', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const operations = { list: vi.fn(async () => []), status: vi.fn() };
    await expect(
      inspectAssociatedWorktrees({ sessionId: 'session-a', cwd: '/repo', operations, signal: controller.signal }),
    ).rejects.toThrow('cancelled');
    expect(
      await inspectAssociatedWorktrees({
        sessionId: 'session-a',
        cwd: '/repo',
        operations,
        isActive: () => false,
      }),
    ).toEqual({ available: false, reason: 'unavailable', worktrees: [] });
  });
});
