import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createWorktreeNamespace } from '../../../src/services/worktreeNamespace';
import type { WorktreeOperations } from '../../../src/services/worktreeOperations';
import { WORKTREE_RECORD_VERSION, type WorktreeRecord } from '../../../src/types/worktreeRegistry';

const record = (overrides: Partial<WorktreeRecord> = {}): WorktreeRecord => ({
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
  ...overrides,
});

function fixture() {
  const operations = {
    workspaceHistory: vi.fn(),
    workspaceStatus: vi.fn(),
    profiles: vi.fn(async () => ({ sparseProfiles: ['full', 'dev'], defaultSparseProfile: 'dev' })),
    expand: vi.fn(async () => record({ sparseProfile: 'dev' })),
    reapply: vi.fn(async () => record({ sparseProfile: 'dev' })),
    spawn: vi.fn(async () => record()),
    close: vi.fn(async () => record()),
    list: vi.fn(async () => [
      record(),
      record({ id: 'wt2', sessionId: 'me', parentSessionId: 'boss' }),
      record({ id: 'wt3', sessionId: 'x', parentSessionId: 'y' }),
    ]),
    status: vi.fn(async () => ({ record: record(), dirtyFiles: ['a.ts'] })),
    merge: vi.fn(async () => record()),
    prune: vi.fn(async () => ({
      remove: [record()],
      forget: [],
      keptDirty: [],
      keptUnknown: [],
      untracked: ['/p'],
      keptBranches: ['b'],
    })),
    send: vi.fn(async () => undefined),
    messages: vi.fn(async () => [
      { version: 1, worktreeId: 'wt1', fromSessionId: 'c', from: 'child', text: 'hi', sentAt: 't' },
    ]),
  };
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const assertAvailable = vi.fn();
  const execution = { cwd: '/repo', sessionId: 'me' };
  const namespace = createWorktreeNamespace({
    operations: operations as unknown as WorktreeOperations,
    execution,
    assertAvailable,
  });
  const run: PoCodemodeRun = {
    sessionId: 'me',
    caller: 'main',
    signal: controller.signal,
    onDispose: (cleanup) => void cleanups.push(cleanup as () => void),
  };
  const members = namespace.bind(run);
  const call = (name: string) => members[name] as (...args: unknown[]) => Promise<unknown>;
  return { operations, namespace, members, call, controller, cleanups, assertAvailable, run, execution };
}

describe('worktrees namespace', () => {
  it('exposes one method per run_worktree action and rejects a foreign session', () => {
    const test = fixture();
    expect(Object.keys(test.members).sort()).toEqual(
      [
        'close',
        'expand',
        'inspect',
        'workspaceHistory',
        'workspaceStatus',
        'list',
        'merge',
        'messages',
        'profiles',
        'prune',
        'reapply',
        'send',
        'spawn',
        'startWorkflow',
        'status',
      ].sort(),
    );
    for (const name of Object.keys(test.members)) expect(test.namespace.declarations).toContain(`  ${name}(`);
    expect(() => test.namespace.bind({ ...test.run, sessionId: 'other' })).toThrow('another session');
    // discover() labels exactly the members with a human approval policy as needing the person.
    expect(Object.keys(test.namespace.approval ?? {}).sort()).toEqual(['close', 'prune']);
  });

  it('exposes restricted read-only inspect for explicitly associated worktrees only', async () => {
    const test = fixture();
    expect(test.namespace.portable).toBe(true);
    expect(test.namespace.access?.childScope).toBe('session-only');
    expect(test.namespace.access?.members?.inspect).toEqual({ effect: 'read', forkReadonly: 'steering' });
    const result = (await test.call('inspect')()) as {
      available: boolean;
      worktrees: Array<Record<string, unknown>>;
    };
    expect(result.available).toBe(true);
    expect(result.worktrees.map((w) => w.id)).toEqual(['wt1', 'wt2']);
    for (const wt of result.worktrees) {
      expect(wt).not.toHaveProperty('path');
      expect(wt).not.toHaveProperty('repositoryRoot');
      expect(['parent', 'child']).toContain(wt.relationship);
    }
    const other = (await test.call('inspect')({ id: 'wt3' })) as {
      available: boolean;
      worktrees: Array<Record<string, unknown>>;
    };
    expect(other).toEqual({ available: true, worktrees: [] });
    await expect(test.call('inspect')({ id: 'wt1', extra: true })).rejects.toThrow(/Only the optional id field/);
    await expect(test.call('inspect')({ id: 123 })).rejects.toThrow(/string worktree id/);
  });

  it('returns records with the caller relationship', async () => {
    const test = fixture();
    const listed = await test.call('list')();
    expect(listed).toMatchObject([
      { id: 'wt1', relationship: 'parent' },
      { id: 'wt2', relationship: 'child' },
      { id: 'wt3', relationship: 'other' },
    ]);
    expect(test.operations.list).toHaveBeenCalledWith({ cwd: '/repo', sessionId: 'me' });
    const status = await test.call('status')('wt1');
    expect(status).toMatchObject({ worktree: { id: 'wt1' }, dirtyFiles: ['a.ts'] });
  });

  it('spawns with the abort signal and forwards options', async () => {
    const test = fixture();
    await test.call('spawn')({ branch: 'feature', task: 'go' });
    expect(test.operations.spawn).toHaveBeenCalledWith(
      { cwd: '/repo', sessionId: 'me' },
      { branch: 'feature', task: 'go' },
      { signal: test.run.signal },
    );
    await test.call('close')('wt1', { force: true });
    expect(test.operations.close).toHaveBeenCalledWith(
      { cwd: '/repo', sessionId: 'me' },
      'wt1',
      true,
      undefined,
      undefined,
    );
    await test.call('merge')('wt1', { message: 'merge it' });
    expect(test.operations.merge).toHaveBeenCalledWith({ cwd: '/repo', sessionId: 'me' }, 'wt1', 'merge it');
    await test.call('merge')('wt1');
    expect(test.operations.merge).toHaveBeenLastCalledWith({ cwd: '/repo', sessionId: 'me' }, 'wt1');
    expect(await test.call('prune')({ dryRun: true })).toMatchObject({ untracked: ['/p'], keptBranches: ['b'] });
    expect(test.operations.prune).toHaveBeenCalledWith({ cwd: '/repo', sessionId: 'me' }, true, undefined);
    expect(await test.call('send')('wt1', 'hello')).toBeUndefined();
    expect(test.operations.send).toHaveBeenCalledWith({ cwd: '/repo', sessionId: 'me' }, 'wt1', 'hello');
    expect(await test.call('messages')('wt1')).toHaveLength(1);
  });

  it('forwards sparse profile selection and sparse mutations with the run signal', async () => {
    const test = fixture();
    await test.call('spawn')({ branch: 'feature', sparseProfile: 'dev' });
    expect(test.operations.spawn).toHaveBeenCalledWith(
      test.execution,
      { branch: 'feature', sparseProfile: 'dev' },
      { signal: test.run.signal },
    );
    expect(await test.call('profiles')({ baseRef: 'origin/main' })).toEqual({
      sparseProfiles: ['full', 'dev'],
      defaultSparseProfile: 'dev',
    });
    await test.call('expand')('wt1', ['docs']);
    expect(test.operations.expand).toHaveBeenCalledWith(test.execution, 'wt1', ['docs'], { signal: test.run.signal });
    await test.call('reapply')('wt1');
    expect(test.operations.reapply).toHaveBeenCalledWith(test.execution, 'wt1', { signal: test.run.signal });
    await expect(test.call('spawn')({ branch: 'x', sparseProfile: 3 })).rejects.toThrow('nonblank');
    await expect(test.call('expand')('wt1', [])).rejects.toThrow('nonempty folders');
  });

  it('rejects malformed arguments before touching git', async () => {
    const test = fixture();
    await expect(test.call('spawn')({})).rejects.toThrow();
    await expect(test.call('spawn')({ branch: 'x', bogus: 1 })).rejects.toThrow('does not accept');
    await expect(test.call('close')('')).rejects.toThrow();
    await expect(test.call('send')('wt1', undefined)).rejects.toThrow();
    await expect(test.call('prune')({ dryRun: 'yes' })).rejects.toThrow('boolean');
    await expect(test.call('profiles')({ action: 'list' })).rejects.toThrow();
    await expect(test.call('prune')(false)).rejects.toThrow();
    await expect(test.call('close')('wt1', [])).rejects.toThrow();
    for (const operation of Object.values(test.operations)) expect(operation).not.toHaveBeenCalled();
  });

  it.each(['child', undefined] as const)(
    'keeps every mutation with the main agent and gives a %s caller only a read-only prune plan',
    async (caller) => {
      const test = fixture();
      const previewPrune = vi.fn(async () => ({
        remove: [record()],
        forget: [],
        keptDirty: [],
        keptUnknown: [],
        untracked: [],
        keptBranches: [],
      }));
      const { caller: _main, ...unmarked } = test.run;
      const members = createWorktreeNamespace({
        operations: { ...test.operations, previewPrune } as unknown as WorktreeOperations,
        execution: test.execution,
        assertAvailable: test.assertAvailable,
      }).bind(caller === undefined ? unmarked : { ...unmarked, caller });
      const call = (name: string) => members[name] as (...args: unknown[]) => Promise<unknown>;
      const mutations: [string, unknown[]][] = [
        ['spawn', [{ branch: 'x' }]],
        ['startWorkflow', [{ key: 'verify.workflow.yaml' }]],
        ['merge', ['wt1']],
        ['close', ['wt1']],
        ['prune', [{}]],
        ['send', ['wt1', 'hi']],
        ['messages', ['wt1']],
        ['expand', ['wt1', ['docs']]],
        ['reapply', ['wt1']],
      ];
      for (const [name, args] of mutations)
        await expect(call(name)(...args)).rejects.toMatchObject({ code: 'main_agent_only' });
      await expect(call('inspect')()).rejects.toMatchObject({ code: 'main_agent_only' });
      expect(await call('prune')({ dryRun: true })).toMatchObject({ remove: [{ id: 'wt1', relationship: 'parent' }] });
      expect(previewPrune).toHaveBeenCalledWith(test.execution);
      for (const operation of Object.values(test.operations)) expect(operation).not.toHaveBeenCalled();
      expect(await call('list')()).toHaveLength(3);
    },
  );

  it('refuses after abort, dispose or an unavailable session', async () => {
    const aborted = fixture();
    aborted.controller.abort();
    await expect(aborted.call('list')()).rejects.toThrow();
    const disposed = fixture();
    for (const cleanup of disposed.cleanups) cleanup();
    await expect(disposed.call('list')()).rejects.toThrow('disposed');
    const unavailable = fixture();
    unavailable.assertAvailable.mockImplementation(() => {
      throw new Error('Unavailable');
    });
    await expect(unavailable.call('list')()).rejects.toThrow('Unavailable');
    for (const test of [aborted, disposed, unavailable]) expect(test.operations.list).not.toHaveBeenCalled();
  });
});

describe('worktrees namespace call records', () => {
  it('reports each action for the run_worktree card, with the tool text, and failures with their error', async () => {
    const test = fixture();
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record });
    await (members.list as (...args: unknown[]) => Promise<unknown>)();
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'worktrees.list',
        tool: 'run_worktree',
        args: { action: 'list' },
        ok: true,
        result: expect.objectContaining({
          content: [{ type: 'text', text: expect.stringMatching(/^3 worktree\(s\):\nwt1 {2}feature {2}running/u) }],
          details: expect.objectContaining({ action: 'list' }),
        }),
      }),
    );
    test.operations.close.mockRejectedValueOnce(new Error('dirty tree'));
    await expect((members.close as (...args: unknown[]) => Promise<unknown>)('wt1')).rejects.toThrow('dirty tree');
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'worktrees.close', ok: false, error: 'dirty tree' }),
    );
  });
});

describe('worktrees namespace access', () => {
  it('limits steering inspection separately from current workspace reads', () => {
    const ns = fixture().namespace;
    const access = ns.access;
    expect(ns.portable).toBe(true);
    expect(access?.childScope).toBe('session-only');
    expect(access?.effect).toBe('write');
    expect(access?.members?.list).toEqual({ effect: 'read' });
    expect(access?.members?.status).toEqual({ effect: 'read' });
    expect(access?.members?.profiles).toEqual({ effect: 'read' });
    expect(access?.members?.messages).toEqual({ effect: 'read' });
    expect(access?.members?.inspect).toEqual({ effect: 'read', forkReadonly: 'steering' });
    for (const [name, member] of Object.entries(access?.members ?? {})) {
      if (name === 'workspaceHistory' || name === 'workspaceStatus')
        expect(member).toEqual({ effect: 'read', forkReadonly: true });
      else if (name !== 'inspect') expect(member.forkReadonly).toBeUndefined();
    }
  });

  it('binds only inspection for fork-readonly and omits all other reads and mutations', async () => {
    const test = fixture();
    const forkMembers = test.namespace.bind({ ...test.run, caller: 'fork-readonly' });
    expect(Object.keys(forkMembers)).toEqual(['inspect', 'workspaceHistory', 'workspaceStatus']);
    for (const omitted of [
      'list',
      'status',
      'profiles',
      'messages',
      'spawn',
      'startWorkflow',
      'expand',
      'reapply',
      'close',
      'merge',
      'prune',
      'send',
    ]) {
      expect(forkMembers[omitted]).toBeUndefined();
    }
    const inspect = forkMembers.inspect as (options?: unknown) => Promise<{
      available: boolean;
      worktrees: Array<Record<string, unknown>>;
    }>;
    const result = await inspect();
    expect(result.available).toBe(true);
    expect(result.worktrees.map((w) => w.id)).toEqual(['wt1', 'wt2']);
    for (const wt of result.worktrees) {
      expect(wt).not.toHaveProperty('path');
      expect(wt).not.toHaveProperty('repositoryRoot');
    }
  });

  it.each(['workspaceHistory', 'workspaceStatus'] as const)(
    'pins %s to the current checkout and rejects overrides and revoked results',
    async (name) => {
      const test = fixture();
      const read = test.namespace.bind({ ...test.run, caller: 'fork-readonly' })[name] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      const child = test.namespace.bind({ ...test.run, caller: 'child' })[name] as () => Promise<unknown>;
      await expect(child()).rejects.toMatchObject({ code: 'main_agent_only' });
      await expect(read({ cwd: '/other', args: ['--exec'] })).rejects.toThrow('no arguments');
      expect(test.operations[name]).not.toHaveBeenCalled();
      const result = { evidence: [] };
      test.operations[name].mockResolvedValue(result);
      const value = await read();
      expect(value).toEqual(result);
      expect(value).not.toBe(result);
      expect(test.operations[name]).toHaveBeenCalledWith('/repo', test.run.signal);
      const pending = read();
      test.execution.cwd = '/other';
      await expect(pending).rejects.toThrow('Workspace changed');
      test.cleanups.forEach((cleanup) => cleanup());
      await expect(read()).rejects.toThrow('disposed');
    },
  );

  it('revokes captured fork-readonly inspect closures on abort, dispose, in-flight dispose, and unavailability', async () => {
    const aborted = fixture();
    const abortedInspect = aborted.namespace.bind({ ...aborted.run, caller: 'fork-readonly' })
      .inspect as () => Promise<unknown>;
    aborted.controller.abort();
    await expect(abortedInspect()).rejects.toThrow();
    expect(aborted.operations.list).not.toHaveBeenCalled();

    const disposed = fixture();
    const disposedInspect = disposed.namespace.bind({ ...disposed.run, caller: 'fork-readonly' })
      .inspect as () => Promise<unknown>;
    for (const cleanup of disposed.cleanups) cleanup();
    await expect(disposedInspect()).rejects.toThrow('disposed');
    expect(disposed.operations.list).not.toHaveBeenCalled();

    const unavailable = fixture();
    const unavailableInspect = unavailable.namespace.bind({ ...unavailable.run, caller: 'fork-readonly' })
      .inspect as () => Promise<unknown>;
    unavailable.assertAvailable.mockImplementation(() => {
      throw new Error('Unavailable');
    });
    await expect(unavailableInspect()).rejects.toThrow('Unavailable');
    expect(unavailable.operations.list).not.toHaveBeenCalled();

    const inFlight = fixture();
    const inFlightInspect = inFlight.namespace.bind({ ...inFlight.run, caller: 'fork-readonly' })
      .inspect as () => Promise<unknown>;
    let resolveList!: (value: WorktreeRecord[]) => void;
    inFlight.operations.list.mockImplementationOnce(
      () =>
        new Promise<WorktreeRecord[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    const pending = inFlightInspect();
    await Promise.resolve();
    for (const cleanup of inFlight.cleanups) cleanup();
    resolveList([record()]);
    await expect(pending).rejects.toThrow('disposed');
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract(fixture());
});
