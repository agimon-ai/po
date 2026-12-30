import type { PoWorkflowRunState, PoWorkflowExecutionPolicyRequest } from '@agimon-ai/po-core/workflow';
import { describe, expect, it, vi } from 'vitest';

import { createWorkflowPolicyTable, createWorkflowServices } from '../../../src/services/workflowServices';

const state: PoWorkflowRunState = {
  run: { runId: 'generation', ownerSessionId: 'owner', runKey: 'key', registryWorkspace: 'workspace' },
  stage: 'running',
  jobs: [],
};
const config = {
  definition: { source: 'repo', key: '.po/workflows/test.yaml' },
  revision: 'parsed-hash',
  workflow: { jobs: { build: {} } },
};

describe('public workflow services', () => {
  it('withdraws only the owner and rejects invalid ownership updates', async () => {
    const services = createWorkflowServices();
    const owner = services.forSession('owner');
    const listener = vi.fn();
    owner.subscribe('generation', listener);
    services.update('intruder', state);
    expect(await owner.readState('generation')).toBeUndefined();
    services.update('owner', state);
    expect(await owner.readConfig('generation')).toBeUndefined();
    services.update('intruder', { ...state, run: { ...state.run, ownerSessionId: 'intruder' } });
    expect(await owner.readState('generation')).toEqual(state);
    services.withdraw('unrelated');
    expect(await owner.readState('generation')).toEqual(state);
    services.withdraw('owner');
    expect(await owner.readState('generation')).toBeUndefined();
    listener.mockClear();
    services.update('owner', state);
    expect(listener).not.toHaveBeenCalled();
    services.dispose();
    expect(services.list()).toEqual([]);
    const disposedListener = vi.fn();
    services.subscribe(disposedListener)();
    owner.subscribe('generation', disposedListener)();
    expect(disposedListener).not.toHaveBeenCalled();
  });

  it('replays source registrations and fences stale handles', () => {
    const services = createWorkflowServices();
    const listener = vi.fn();
    const stop = services.subscribe(listener);
    expect(listener).toHaveBeenLastCalledWith([]);
    expect(() => services.register({ source: 'bad', directory: 'relative' })).toThrow();
    const first = services.register({ source: 'repo', directory: '/repo' });
    expect(() => services.register({ source: 'repo', directory: '/other' })).toThrow();
    first.dispose();
    const next = services.register({ source: 'repo', directory: '/new' });
    first.dispose();
    expect(services.list()).toEqual([{ source: 'repo', directory: '/new' }]);
    stop();
    next.dispose();
    services.dispose();
    expect(() => services.register({ source: 'repo', directory: '/repo' })).toThrow();
  });

  it('keeps parsed snapshots private to owner and authorized launcher, with terminal replay', async () => {
    const services = createWorkflowServices();
    services.update('owner', state, 'launcher', config);
    const owner = services.forSession('owner');
    const launcher = services.forSession('launcher');
    const sibling = services.forSession('sibling');
    expect(await sibling.readConfig('generation')).toBeUndefined();
    expect(await sibling.readState('generation')).toBeUndefined();
    const unauthorized = vi.fn();
    sibling.subscribe('generation', unauthorized);
    expect(await launcher.readConfig('generation')).toEqual(config);
    const copy = await owner.readConfig('generation');
    (copy!.workflow as Record<string, unknown>).jobs = 'mutated';
    expect(await owner.readConfig('generation')).toEqual(config);
    const listener = vi.fn();
    const stop = launcher.subscribe('generation', listener);
    expect(listener).toHaveBeenLastCalledWith(state);
    services.update('owner', { ...state, stage: 'completed', outcome: 'success' }, 'launcher');
    const terminal = vi.fn();
    owner.subscribe('generation', terminal);
    expect(terminal).toHaveBeenLastCalledWith({ ...state, stage: 'completed', outcome: 'success' });
    expect(unauthorized).not.toHaveBeenCalled();
    services.update('owner', state, 'launcher', { ...config, revision: 'next' });
    expect((await owner.readConfig('generation'))?.revision).toBe('next');
    expect((await owner.readState('generation'))?.stage).toBe('completed');
    stop();
    services.withdraw('owner');
    expect(await launcher.readConfig('generation')).toBeUndefined();
    services.dispose();
    services.update('owner', state, 'launcher', config);
    expect(await owner.readState('generation')).toBeUndefined();
  });
  it('never retags an old terminal replay when configuration carries a newer same-run operation', async () => {
    const services = createWorkflowServices();
    const binding = {
      association: { coordinator: 'claims', key: 'task' },
      epoch: { admissionId: 'admission', operationId: 'A' },
    };
    const terminal: PoWorkflowRunState = { ...state, stage: 'completed', outcome: 'success', binding };
    services.update('owner', terminal, 'launcher');
    const next = { ...state, binding: { ...binding, epoch: { ...binding.epoch, operationId: 'B' } } };
    services.update('owner', next, 'launcher', config);
    const listener = vi.fn();
    const stop = services.forSession('launcher').subscribe(state.run.runId, listener);
    expect(listener).toHaveBeenLastCalledWith(terminal);
    expect(await services.forSession('owner').readState(state.run.runId)).toEqual(terminal);
    services.update('owner', next, 'launcher');
    services.update('owner', { ...next, stage: 'completed', outcome: 'success' }, 'launcher');
    expect(listener).toHaveBeenLastCalledWith({ ...next, stage: 'completed', outcome: 'success' });
    stop();
    services.dispose();
  });

  it('scopes policy callbacks to their trusted source session and fences stale disposal', async () => {
    const services = createWorkflowServices();
    const request: PoWorkflowExecutionPolicyRequest = {
      binding: {
        association: { coordinator: 'claims', key: 'task' },
        epoch: { admissionId: 'admission', operationId: 'operation' },
      },
      reason: 'launch',
      ownerSessionId: 'owner',
      launcherSessionId: 'source',
      signal: new AbortController().signal,
    };
    const other = vi.fn(async () => undefined);
    services.registerPolicy('other', 'claims', other, { environmentKeys: [] });
    await expect(services.beforeExecution(request)).rejects.toThrow('source session');
    const first = services.registerPolicy('source', 'claims', async () => ({ environment: { CLAIM_ID: 'one' } }), {
      environmentKeys: ['CLAIM_ID'],
    });
    expect(await services.beforeExecution(request)).toEqual({ environment: { CLAIM_ID: 'one' } });
    first.dispose();
    services.registerPolicy('source', 'claims', async () => ({ environment: { CLAIM_ID: 'two' } }), {
      environmentKeys: ['CLAIM_ID'],
    });
    first.dispose();
    expect(await services.beforeExecution(request)).toEqual({ environment: { CLAIM_ID: 'two' } });
    expect(other).not.toHaveBeenCalled();
    services.dispose();
  });

  it('keeps a remounted session coordinator when the replaced runtime disposes after it registers', async () => {
    const services = createWorkflowServices();
    const request: PoWorkflowExecutionPolicyRequest = {
      binding: {
        association: { coordinator: 'claims', key: 'task' },
        epoch: { admissionId: 'admission', operationId: 'operation' },
      },
      reason: 'launch',
      ownerSessionId: 'owner',
      launcherSessionId: 'source',
      signal: new AbortController().signal,
    };
    const replaced = services.registerPolicy('source', 'claims', async () => ({ environment: { CLAIM_ID: 'old' } }), {
      environmentKeys: ['CLAIM_ID'],
    });
    services.registerPolicy('source', 'claims', async () => ({ environment: { CLAIM_ID: 'new' } }), {
      environmentKeys: ['CLAIM_ID'],
    });
    replaced.dispose();
    expect(await services.beforeExecution(request)).toEqual({ environment: { CLAIM_ID: 'new' } });
    services.dispose();
  });

  it('rejects in-flight stale policy responses, unlisted environment, protected keys and aborted callbacks', async () => {
    const services = createWorkflowServices();
    const abort = new AbortController();
    const request: PoWorkflowExecutionPolicyRequest = {
      binding: {
        association: { coordinator: 'claims', key: 'task' },
        epoch: { admissionId: 'admission', operationId: 'operation' },
      },
      reason: 'resume',
      ownerSessionId: 'owner',
      launcherSessionId: 'source',
      signal: abort.signal,
    };
    let finish!: () => void;
    const first = services.registerPolicy(
      'source',
      'claims',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      { environmentKeys: [] },
    );
    const pending = services.beforeExecution(request);
    first.dispose();
    const next = services.registerPolicy('source', 'claims', async () => ({ environment: { UNLISTED: 'no' } }), {
      environmentKeys: ['CLAIM_ID'],
    });
    finish();
    await expect(pending).rejects.toThrow('registration changed');
    await expect(services.beforeExecution(request)).rejects.toThrow('unregistered environment key');
    next.dispose();
    expect(() =>
      services.registerPolicy('source', 'claims', async () => undefined, { environmentKeys: ['PO_SESSION_ID'] }),
    ).toThrow('Protected');
    const callback = vi.fn(async () => undefined);
    services.registerPolicy('source', 'claims', callback, { environmentKeys: [] });
    abort.abort();
    await expect(services.beforeExecution(request)).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
    services.dispose();
  });

  const recovery = (signal = new AbortController().signal): PoWorkflowExecutionPolicyRequest => ({
    binding: {
      association: { coordinator: 'claims', key: 'task' },
      epoch: { admissionId: 'admission', operationId: 'operation' },
    },
    reason: 'recover',
    ownerSessionId: 'owner',
    launcherSessionId: 'source',
    signal,
  });

  it('revives a dormant launcher and admits once its coordinator registers again', async () => {
    let services!: ReturnType<typeof createWorkflowServices>;
    const revive = vi.fn(async () => {
      // The revived session mounts and its coordinator registers, as po-agiflow does on mount.
      queueMicrotask(() =>
        services.registerPolicy('source', 'claims', async () => ({ environment: { CLAIM_ID: 'held' } }), {
          environmentKeys: ['CLAIM_ID'],
        }),
      );
      return 'revived' as const;
    });
    services = createWorkflowServices({ sessions: () => ({ dormant: () => [{ sessionId: 'source' }], revive }) });
    expect(await services.beforeExecution(recovery())).toEqual({ environment: { CLAIM_ID: 'held' } });
    expect(revive).toHaveBeenCalledExactlyOnceWith('source', { automatic: true });
    services.dispose();
  });

  it('shares a revived policy within one durable host and never borrows another host’s registration', async () => {
    const other = createWorkflowServices({ durableHost: { policyTable: createWorkflowPolicyTable() } });
    const wrongPolicy = vi.fn(async () => undefined);
    other.registerPolicy('source', 'claims', wrongPolicy, { environmentKeys: [] });
    const policyTable = createWorkflowPolicyTable();
    const launcher = createWorkflowServices({ durableHost: { policyTable } });
    const owner = createWorkflowServices({
      durableHost: {
        policyTable,
        reviveLauncher: async (id) => {
          launcher.registerPolicy(id, 'claims', async () => ({ environment: { CLAIM_ID: 'same-object' } }), {
            environmentKeys: ['CLAIM_ID'],
          });
          return 'revived';
        },
      },
    });
    expect(await owner.beforeExecution(recovery())).toEqual({ environment: { CLAIM_ID: 'same-object' } });
    expect(wrongPolicy).not.toHaveBeenCalled();
    for (const services of [other, launcher, owner]) services.dispose();
  });

  it.each([
    ['a live launcher without a coordinator', [], 'revived'],
    ['a launcher that is gone', [{ sessionId: 'source' }], 'not_found'],
    ['a launcher paused by crash recovery', [{ sessionId: 'source' }], 'paused'],
  ] as const)('refuses %s without waiting', async (_name, dormant, outcome) => {
    const revive = vi.fn(async () => outcome);
    const services = createWorkflowServices({
      sessions: () => ({ dormant: () => dormant, revive }),
      reviveTimeoutMs: 60_000,
    });
    await expect(services.beforeExecution(recovery())).rejects.toThrow('source session');
    expect(revive).toHaveBeenCalledTimes(dormant.length);
    services.dispose();
  });

  it('stops waiting for a revived launcher on timeout, abort or disposal', async () => {
    const sessions = () => ({ dormant: () => [{ sessionId: 'source' }], revive: async () => 'revived' as const });
    const timed = createWorkflowServices({ sessions, reviveTimeoutMs: 10 });
    await expect(timed.beforeExecution(recovery())).rejects.toThrow('source session');
    const abort = new AbortController();
    const aborted = createWorkflowServices({ sessions, reviveTimeoutMs: 60_000 });
    const pending = aborted.beforeExecution(recovery(abort.signal));
    abort.abort();
    await expect(pending).rejects.toThrow();
    const disposed = createWorkflowServices({ sessions, reviveTimeoutMs: 60_000 });
    const waiting = disposed.beforeExecution(recovery());
    await Promise.resolve();
    disposed.dispose();
    await expect(waiting).rejects.toThrow('source session');
    timed.dispose();
    aborted.dispose();
  });

  it('admits through a reloaded services copy against the launcher coordinator registered on the copy it mounted with', async () => {
    // The launcher session kept the copy it mounted with; the owner remounted after a workspace reload.
    const policyTable = createWorkflowPolicyTable();
    const launcherCopy = createWorkflowServices({ policyTable });
    const ownerCopy = createWorkflowServices({ policyTable });
    const registration = launcherCopy.registerPolicy(
      'source',
      'claims',
      async () => ({ environment: { CLAIM_ID: 'held' } }),
      { environmentKeys: ['CLAIM_ID'], settle: async () => undefined },
    );
    expect(await ownerCopy.beforeExecution(recovery())).toEqual({ environment: { CLAIM_ID: 'held' } });
    // Disposing a copy withdraws only what registered through it.
    ownerCopy.dispose();
    const next = createWorkflowServices({ policyTable });
    expect(await next.beforeExecution(recovery())).toEqual({ environment: { CLAIM_ID: 'held' } });
    launcherCopy.dispose();
    await expect(next.beforeExecution(recovery())).rejects.toThrow('source session');
    registration.dispose();
    next.dispose();
  });

  it('does not share Node registrations between hub resources', async () => {
    const launcher = createWorkflowServices({ policyTable: createWorkflowPolicyTable() });
    const other = createWorkflowServices({ policyTable: createWorkflowPolicyTable() });
    const callback = vi.fn(async () => undefined);
    launcher.registerPolicy('source', 'claims', callback, { environmentKeys: [] });
    await expect(other.beforeExecution(recovery())).rejects.toThrow('source session');
    expect(callback).not.toHaveBeenCalled();
    launcher.dispose();
    other.dispose();
  });
});
