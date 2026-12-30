import { describe, expect, it, vi } from 'vitest';

import { executeRunWorktreeTool, RUN_WORKTREE_TOOL_NAME, validateParams } from '../../../src/services/runWorktree';
import type { WorktreeOperations } from '../../../src/services/worktreeOperations';
import { WORKTREE_RECORD_VERSION, type WorktreeRecord } from '../../../src/types/worktreeRegistry';

const RECORD: WorktreeRecord = {
  version: WORKTREE_RECORD_VERSION,
  id: 'a1b2c3d4',
  branch: 'wt/one',
  baseRef: 'main',
  path: '/tmp/worktrees/wt-one--a1b2c3d4',
  repositoryRoot: '/repo',
  sessionId: 'session-9',
  parentSessionId: 'parent-1',
  status: 'running',
  createdAt: '2026-01-01T00:00:00.000Z',
};

function operations(overrides: Partial<WorktreeOperations> = {}): WorktreeOperations {
  return {
    workspaceHistory: vi.fn(),
    workspaceStatus: vi.fn(),
    profiles: vi.fn().mockResolvedValue({ sparseProfiles: ['full', 'dev'] }),
    expand: vi.fn().mockResolvedValue(RECORD),
    reapply: vi.fn().mockResolvedValue(RECORD),
    linkWorkflow: vi.fn().mockResolvedValue(RECORD),
    spawn: vi.fn().mockResolvedValue(RECORD),
    close: vi.fn().mockResolvedValue(RECORD),
    list: vi.fn().mockResolvedValue([RECORD]),
    status: vi.fn().mockResolvedValue({ record: RECORD, dirtyFiles: [] }),
    merge: vi.fn().mockResolvedValue(RECORD),
    prune: vi
      .fn()
      .mockResolvedValue({ remove: [], forget: [], untracked: [], keptDirty: [], keptUnknown: [], keptBranches: [] }),
    send: vi.fn().mockResolvedValue(undefined),
    messages: vi.fn().mockResolvedValue([]),
    inspectClose: vi.fn(),
    previewPrune: vi.fn(),
    ...overrides,
  };
}

const CTX = { cwd: '/repo', sessionId: 'parent-1' };

/** Drives the service the way the server tool does: validate, then execute with a progress channel. */
async function call(ops: WorktreeOperations, params: unknown): Promise<string> {
  const result = await executeRunWorktreeTool(validateParams(params), ops, CTX, { onProgress: () => undefined });
  return result.content.map((block) => block.text).join('\n');
}

describe('execute', () => {
  it('declares the run_worktree tool', () => {
    expect(RUN_WORKTREE_TOOL_NAME).toBe('run_worktree');
  });

  it('spawns and reports the path and session', async () => {
    const ops = operations();
    const content = await call(ops, { action: 'spawn_worktree', branch: 'wt/one' });

    expect(ops.spawn).toHaveBeenCalledWith(
      { cwd: '/repo', sessionId: 'parent-1' },
      { branch: 'wt/one' },
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
    expect(content).toContain('a1b2c3d4');
    expect(content).toContain(RECORD.path);
    expect(content).toContain('session-9');
  });

  it('passes an explicit baseRef, name, and task through', async () => {
    const ops = operations();
    await call(ops, { action: 'spawn_worktree', branch: 'wt/one', baseRef: 'v1', name: 'Auth', task: 'Build it' });
    expect(ops.spawn).toHaveBeenCalledWith(
      expect.anything(),
      {
        branch: 'wt/one',
        baseRef: 'v1',
        name: 'Auth',
        task: 'Build it',
      },
      expect.anything(),
    );
  });

  // The host's answer to a call that takes minutes: an abort it can pull, and
  // a channel to say what is happening. Dropping either is what made a spawn
  // look hung and let an abandoned one run on.
  it('hands the host signal and progress channel to spawn', async () => {
    const ops = operations();
    const controller = new AbortController();
    const updates: string[] = [];

    await executeRunWorktreeTool(validateParams({ action: 'spawn_worktree', branch: 'wt/one' }), ops, CTX, {
      signal: controller.signal,
      onProgress: (label) => updates.push(label),
    });

    const [, , options] = (ops.spawn as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]!;
    const { signal, onProgress } = options as { signal: AbortSignal; onProgress: (label: string) => void };
    expect(signal).toBe(controller.signal);
    onProgress('installing\u2026');
    expect(updates).toEqual(['installing\u2026']);
  });
  // force must never be implicit: the default has to reach the operation as
  // false, or a plain close would discard work.
  it('closes without force by default', async () => {
    const ops = operations();
    await call(ops, { action: 'close_worktree', id: 'a1b2c3d4' });
    expect(ops.close).toHaveBeenCalledWith(expect.anything(), 'a1b2c3d4', false, undefined, undefined);
  });

  it('closes with force when asked', async () => {
    const ops = operations();
    await call(ops, { action: 'close_worktree', id: 'a1b2c3d4', force: true });
    expect(ops.close).toHaveBeenCalledWith(expect.anything(), 'a1b2c3d4', true, undefined, undefined);
  });

  it('labels list records relative to the calling session', async () => {
    const child = { ...RECORD, id: 'child', parentSessionId: 'someone-else', sessionId: 'parent-1' };
    const other = { ...RECORD, id: 'other', parentSessionId: 'someone-else' };
    const content = await call(operations({ list: vi.fn().mockResolvedValue([RECORD, child, other]) }), {
      action: 'list',
    });
    expect(content).toContain('a1b2c3d4  wt/one  running  (parent)');
    expect(content).toContain('child  wt/one  running  (child)');
    expect(content).toContain('other  wt/one  running  (other session)');
  });

  it('says so plainly when there are none', async () => {
    const content = await call(operations({ list: vi.fn().mockResolvedValue([]) }), { action: 'list' });
    expect(content).toBe('No worktrees for this repository.');
  });

  it('reports a clean worktree as clean', async () => {
    const content = await call(operations(), { action: 'status', id: 'a1b2c3d4' });
    expect(content).toContain('(parent)');
    expect(content).toContain('Clean.');
  });

  it('names the dirty files in status', async () => {
    const ops = operations({
      status: vi.fn().mockResolvedValue({ record: RECORD, dirtyFiles: ['src/a.ts', 'src/b.ts'] }),
    });
    const content = await call(ops, { action: 'status', id: 'a1b2c3d4' });
    expect(content).toContain('(parent)');
    expect(content).toContain('src/a.ts, src/b.ts');
  });

  it('merges', async () => {
    const ops = operations();
    const content = await call(ops, { action: 'merge', id: 'a1b2c3d4', message: 'ship' });
    expect(ops.merge).toHaveBeenCalledWith(expect.anything(), 'a1b2c3d4', 'ship');
    expect(content).toContain('Merged wt/one');
  });

  it('says a dry-run prune changed nothing', async () => {
    const ops = operations();
    const content = await call(ops, { action: 'prune', dryRun: true });
    expect(ops.prune).toHaveBeenCalledWith(expect.anything(), true, undefined);
    expect(content).toContain('nothing was changed');
  });

  it('reports what a prune kept for holding work', async () => {
    const ops = operations({
      prune: vi.fn().mockResolvedValue({
        remove: [],
        forget: [],
        untracked: [],
        keptDirty: [RECORD],
        keptUnknown: [],
        keptBranches: ['wt/one'],
      }),
    });
    const content = await call(ops, { action: 'prune' });
    expect(content).toContain('Kept, uncommitted work: a1b2c3d4');
  });

  it('sends a message', async () => {
    const ops = operations();
    const content = await call(ops, { action: 'send', id: 'a1b2c3d4', message: 'go' });
    expect(ops.send).toHaveBeenCalledWith(expect.anything(), 'a1b2c3d4', 'go');
    expect(content).toContain('Message sent');
  });

  it('reads messages, and says so when there are none', async () => {
    expect(await call(operations(), { action: 'messages', id: 'a1b2c3d4' })).toBe('No messages.');
  });

  it('renders each waiting message with its sender', async () => {
    const ops = operations({
      messages: vi.fn().mockResolvedValue([{ version: 1, from: 'child', text: 'done', sentAt: 'T' }]),
    });
    expect(await call(ops, { action: 'messages', id: 'a1b2c3d4' })).toContain('child: done');
  });

  it('rejects an invalid call before touching any operation', async () => {
    const ops = operations();
    await expect(call(ops, { action: 'close_worktree' })).rejects.toThrow(/requires 'id'/u);
    expect(ops.close).not.toHaveBeenCalled();
  });
});

describe('sparse tool boundary', () => {
  it('requires typed nonblank sparse profiles and folders', () => {
    for (const sparseProfile of [true, 1, null, '', '  '])
      expect(() => validateParams({ action: 'spawn_worktree', branch: 'feature', sparseProfile })).toThrow();
    for (const folders of [undefined, [], [''], [3], 'docs'])
      expect(() => validateParams({ action: 'expand', id: 'wt1', folders })).toThrow();
    expect(() => validateParams({ action: 'reapply' })).toThrow('id');
  });
  it('shares sparse operations and forwards the abort signal', async () => {
    const ops = operations();
    const signal = new AbortController().signal;
    await executeRunWorktreeTool(
      validateParams({ action: 'spawn_worktree', branch: 'feature', sparseProfile: 'dev' }),
      ops,
      CTX,
      { signal },
    );
    expect(ops.spawn).toHaveBeenCalledWith(CTX, { branch: 'feature', sparseProfile: 'dev' }, { signal });
    const profiles = await executeRunWorktreeTool(
      validateParams({ action: 'profiles', baseRef: 'origin/main' }),
      ops,
      CTX,
      { signal },
    );
    expect(profiles.details.sparseProfiles).toEqual(['full', 'dev']);
    await executeRunWorktreeTool(validateParams({ action: 'expand', id: 'wt1', folders: ['docs'] }), ops, CTX, {
      signal,
    });
    expect(ops.expand).toHaveBeenCalledWith(CTX, 'wt1', ['docs'], { signal });
    await executeRunWorktreeTool(validateParams({ action: 'reapply', id: 'wt1' }), ops, CTX, { signal });
    expect(ops.reapply).toHaveBeenCalledWith(CTX, 'wt1', { signal });
  });
});

describe('onChanged', () => {
  it('reports the records an action changed, and nothing for reads or a dry-run prune', async () => {
    const changed = { id: 'wt1' } as WorktreeRecord;
    const ops = {
      close: vi.fn(async () => changed),
      list: vi.fn(async () => [changed]),
      prune: vi.fn(async () => ({
        remove: [changed],
        forget: [],
        keptDirty: [],
        keptUnknown: [],
        untracked: [],
        keptBranches: [],
      })),
    } as unknown as WorktreeOperations;
    const onChanged = vi.fn();
    const run = (params: Record<string, unknown>) =>
      executeRunWorktreeTool(validateParams(params), ops, CTX, { onChanged });

    await run({ action: 'list' });
    await run({ action: 'prune', dryRun: true });
    expect(onChanged).not.toHaveBeenCalled();
    await run({ action: 'close_worktree', id: 'wt1' });
    await run({ action: 'prune' });
    expect(onChanged.mock.calls).toEqual([[[changed]], [[changed]]]);
  });
});
