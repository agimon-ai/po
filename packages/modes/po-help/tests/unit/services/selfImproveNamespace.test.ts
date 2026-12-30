import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoSelfImproveReloadResult } from '@agimon-ai/po-core/help';
import { describe, expect, it, vi } from 'vitest';

import { createSelfImproveNamespace as createNamespace } from '../../../src/services/selfImproveNamespace';
import type { SelfImproveOperation } from '../../../src/services/selfImproveNamespace/type';

// Deterministic suffixes for the existing exact-message assertions.
function createSelfImproveNamespace(options: Parameters<typeof createNamespace>[0]) {
  let next = 0;
  return createNamespace({ ...options, operationSuffix: () => String(++next) });
}

const run = (caller?: 'main' | 'child', sessionId = 'one'): PoCodemodeRun => ({
  sessionId,
  ...(caller === undefined ? {} : { caller }),
  signal: new AbortController().signal,
  onDispose: vi.fn(),
});

type Members = Record<string, (input?: unknown) => Promise<Record<string, unknown>>>;

describe('selfImprove namespace', () => {
  it('plans across parent scopes without queuing changes or hiding extra host revisions', async () => {
    const reload = vi.fn();
    const main = createNamespace({
      sessionId: 'one',
      assertActive: vi.fn(),
      failures: () => [],
      service: {
        reload,
        refresh: vi.fn(),
        status: async ({ scope }) => ({
          scope,
          syncNeeded: scope === 'workspace',
          packages: (scope === 'host' ? ['shared', 'extra'] : ['shared']).map((packageName) => ({
            packageName,
            changed: true,
            loaded: 'old',
            built: packageName === 'extra' ? null : 'next',
          })),
        }),
      },
    }).bind(run('main')) as Members;
    const plan = await main.plan!({ packages: ['shared', 'absent'] });
    expect(plan).toMatchObject({
      missing: ['absent'],
      steps: [
        { scope: 'host', action: 'blocked', ownerApproval: true, additionalPackages: ['extra'], unmeasured: ['extra'] },
        { scope: 'workspace', action: 'sync' },
        { scope: 'session', action: 'reload' },
      ],
    });
    await expect(main.plan!({ packages: [] })).rejects.toThrow('nonempty');
    expect(reload).not.toHaveBeenCalled();
  });

  it('stops a matching parent conflict before enqueue but allows an independent copy', async () => {
    const reload = vi.fn(async () => ({ installed: ['p'], removed: [], failed: [] }));
    let parentBuild = 'shared';
    const main = createNamespace({
      sessionId: 'one',
      assertActive: vi.fn(),
      failures: () => [],
      service: {
        reload,
        refresh: vi.fn(),
        status: async ({ scope }) => ({
          scope,
          syncNeeded: false,
          packages: [
            { packageName: 'p', loaded: 'old', built: scope === 'workspace' ? parentBuild : 'shared', changed: true },
          ],
        }),
      },
    }).bind(run('main')) as Members;
    await expect(main.reload!({ scope: 'session' })).rejects.toThrow('Nothing was queued');
    expect(reload).not.toHaveBeenCalled();
    parentBuild = 'separate';
    await main.reload!({ scope: 'session' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('recovers queued and terminal receipts after namespace replacement without replay', async () => {
    const rows = new Map<string, SelfImproveOperation>();
    const db = {
      save: async (_session: string, op: SelfImproveOperation) => {
        rows.set(op.operationId, structuredClone(op));
      },
      get: async (_session: string, id: string) => rows.get(id),
      list: async () => [...rows.values()],
    };
    let finish!: (result: PoSelfImproveReloadResult) => void;
    const reload = vi.fn(
      () =>
        new Promise<PoSelfImproveReloadResult>((resolve) => {
          finish = resolve;
        }),
    );
    const mount = () =>
      createNamespace({
        sessionId: 'one',
        operationStore: () => db,
        assertActive: vi.fn(),
        failures: () => [],
        service: { reload, refresh: vi.fn(async () => undefined) },
      }).bind(run('main')) as Members;
    const first = await mount().reload!({ scope: 'session', packages: ['demo'] });
    const replacement = mount();
    expect(await replacement.operation!(first.operationId)).toMatchObject({ state: 'queued', packages: ['demo'] });
    finish({ installed: ['demo'], removed: [], failed: [] });
    await vi.waitFor(async () =>
      expect(await replacement.operations!()).toMatchObject([{ state: 'applied', operationId: first.operationId }]),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect((await replacement.refresh!({ axes: ['profile'] })).operationId).not.toEqual(first.operationId);
  });
  it('queues a reload, reports its outcome, and refuses callers and scopes it must not serve', async () => {
    let finish: (result: PoSelfImproveReloadResult) => void = () => undefined;
    const reload = vi.fn(() => new Promise<PoSelfImproveReloadResult>((resolve) => (finish = resolve)));
    let active = true;
    const admitMessage = vi.fn(async () => undefined);
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: { reload, refresh: vi.fn() },
      failures: () => [],
      assertActive: () => {
        if (!active) throw new Error('Help mode is not active.');
      },
      admitMessage,
    });
    expect(namespace.declarations).toContain('selfImprove.status({ scope })');
    expect(namespace.declarations).toContain('stop-first');
    expect(() => namespace.bind(run('main', 'two'))).toThrow('another session');
    const main = namespace.bind(run('main')) as Members;

    const queued = await main.reload!({ scope: 'session' });
    expect(queued).toEqual({ operationId: 'reload-1', scope: 'session', state: 'queued' });
    expect(reload).toHaveBeenCalledWith({ scope: 'session', sessionId: 'one' });
    finish({ installed: ['a'], removed: ['b'], failed: [{ packageName: 'c', reason: 'broken' }] });
    await vi.waitFor(async () => expect((await main.operation!('reload-1')).state).toBe('partial'));
    expect((await main.operation!('reload-1')).result).toEqual({
      installed: ['a'],
      removed: ['b'],
      failed: [{ packageName: 'c', reason: 'broken' }],
    });
    // The agent hears the outcome without asking for it.
    expect(admitMessage).toHaveBeenCalledWith(
      {
        type: 'po-help/self-improve',
        text: 'Reload reload-1 (session scope) partial: installed a; removed b; failed c (broken); check selfImprove.plugins() for previous builds. Inspect dependent reconciliation in selfImprove.operation(id) and selfImprove.plugins() before retrying. A stop-first replacement may leave a package unavailable. Tell the person the outcome.',
        display: true,
      },
      'followUp',
    );

    // A host reload needs exact revisions and the person's yes; nothing is queued without them, and confirm grants nothing.
    await expect(main.reload!({ scope: 'global' })).rejects.toThrow("The 'global' scope was renamed to 'host'");
    await expect(main.reload!({ scope: 'host' })).rejects.toThrow('expectedRevisions');
    await expect(main.reload!({ scope: 'host', confirm: true })).rejects.toThrow('confirm grants nothing');
    await expect(main.reload!({ scope: 'host', expectedRevisions: { p: 'r1' } })).rejects.toThrow(
      "host owner's approval",
    );
    await expect(main.reload!({ scope: 'everything' })).rejects.toThrow('scope');
    expect(reload).toHaveBeenCalledOnce();

    // Subagents and unknown callers are refused, and so is a kept reference once Help is off.
    await expect((namespace.bind(run('child')) as Members).reload!({ scope: 'session' })).rejects.toThrow('main agent');
    await expect((namespace.bind(run()) as Members).plugins!()).rejects.toThrow('main agent');
    active = false;
    await expect(main.operation!('reload-1')).rejects.toThrow('Help mode is not active.');
  });

  it('reports a reload that fails as failed, never applied', async () => {
    const admitMessage = vi.fn(() => Promise.reject(new Error('session closed')));
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: {
        reload: () => Promise.reject(new Error('Session reload is not ready yet.')),
        refresh: vi.fn(),
      },
      failures: () => [],
      assertActive: () => undefined,
      admitMessage,
    });
    const main = namespace.bind(run('main')) as Members;
    await main.reload!({ scope: 'workspace' });
    await vi.waitFor(async () =>
      expect(await main.operation!('reload-1')).toMatchObject({
        operationId: 'reload-1',
        scope: 'workspace',
        state: 'failed',
        error: 'Session reload is not ready yet.',
      }),
    );
    // A session that cannot take the message still keeps the outcome readable, with why it was not sent.
    expect(admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Reload reload-1 (workspace scope) failed: Session reload is not ready yet. Inspect dependent reconciliation in selfImprove.operation(id) and selfImprove.plugins() before retrying. A stop-first replacement may leave a package unavailable. Tell the person the outcome.',
      }),
      'followUp',
    );
    await vi.waitFor(async () => expect((await main.operation!('reload-1')).undelivered).toBe('session closed'));
  });

  it('binds outcome delivery while the call is live, so the outcome arrives after the request ends', async () => {
    let finish: (result: PoSelfImproveReloadResult) => void = () => undefined;
    let live = true;
    const send = vi.fn(async () => undefined);
    // Mirrors the host: binding refuses once the submitting request has ended.
    const bindCompletion = vi.fn(() => {
      if (!live) throw new Error('The submitting request is no longer active.');
      return send;
    });
    const admitMessage = vi.fn(async () => {
      if (!live) throw new Error('The submitting request is no longer active.');
    });
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: {
        reload: vi.fn(() => new Promise<PoSelfImproveReloadResult>((resolve) => (finish = resolve))),
        refresh: vi.fn(),
      },
      failures: () => [],
      assertActive: () => undefined,
      admitMessage,
      bindCompletion,
    });
    const main = namespace.bind(run('main')) as Members;
    await main.reload!({ scope: 'session' });
    expect(bindCompletion).toHaveBeenCalledOnce();
    live = false;
    finish({ installed: ['a'], removed: [], failed: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'po-help/self-improve',
        display: true,
        text: expect.stringContaining('reload-1'),
      }),
      expect.stringMatching(/^po-help-self-improve:one:/),
    );
    expect(admitMessage).not.toHaveBeenCalled();
    expect((await main.operation!('reload-1')).undelivered).toBeUndefined();
  });

  it('falls back to admitMessage when binding fails, and records a failed delivery', async () => {
    const send = vi.fn(() => Promise.reject(new Error('outbox full')));
    const admitMessage = vi.fn(async () => undefined);
    const make = (bindCompletion: () => typeof send) =>
      createSelfImproveNamespace({
        sessionId: 'one',
        service: { reload: vi.fn(async () => ({ installed: [], removed: [], failed: [] })), refresh: vi.fn() },
        failures: () => [],
        assertActive: () => undefined,
        admitMessage,
        bindCompletion,
      }).bind(run('main')) as Members;

    const thrower = make(() => {
      throw new Error('aborted');
    });
    await thrower.reload!({ scope: 'session' });
    await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledWith(expect.any(Object), 'followUp'));

    const failing = make(() => send);
    await failing.reload!({ scope: 'session' });
    await vi.waitFor(async () => expect((await failing.operation!('reload-1')).undelivered).toBe('outbox full'));
  });

  it('queues a refresh of every axis by default and rejects unknown axes', async () => {
    let finish: () => void = () => undefined;
    const refresh = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: { reload: vi.fn(), refresh },
      failures: () => [],
      assertActive: () => undefined,
    });
    const main = namespace.bind(run('main')) as Members;
    expect(await main.refresh!()).toEqual({
      operationId: 'refresh-1',
      scope: 'session',
      axes: ['preset', 'domains', 'profile'],
      state: 'queued',
    });
    expect(refresh).toHaveBeenCalledWith({ sessionId: 'one', axes: ['preset', 'domains', 'profile'] });
    finish();
    await vi.waitFor(async () => expect((await main.operation!('refresh-1')).state).toBe('applied'));

    await main.refresh!({ axes: ['profile', 'profile'] });
    expect(refresh).toHaveBeenLastCalledWith({ sessionId: 'one', axes: ['profile'] });
    await expect(main.refresh!({ axes: ['state'] })).rejects.toThrow('refresh axes');
    await expect(main.refresh!({ axes: [] })).rejects.toThrow('refresh axes');
    await expect((namespace.bind(run('child')) as Members).refresh!()).rejects.toThrow('main agent');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps queued operations past the history cap, forgets finished ones, and reports non-Error failures', async () => {
    const pending: Array<() => void> = [];
    const reload = vi.fn(async (): Promise<PoSelfImproveReloadResult> => ({
      installed: ['a'],
      removed: [],
      failed: [],
    }));
    const refresh = vi.fn(() => new Promise<void>((resolve) => pending.push(resolve)));
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: { reload, refresh },
      failures: () => [],
      assertActive: () => undefined,
    });
    const main = namespace.bind(run('main')) as Members;
    await expect(main.reload!()).rejects.toThrow('scope');
    await expect(main.operation!(7)).rejects.toThrow("No operation '7'.");

    await main.reload!({ scope: 'session' });
    await vi.waitFor(async () => expect((await main.operation!('reload-1')).state).toBe('applied'));
    for (let index = 0; index < 20; index += 1) await main.refresh!();
    // reload-1 finished, so it is the one forgotten; the queued refreshes all stay readable.
    await expect(main.operation!('reload-1')).rejects.toThrow('No operation');
    expect((await main.operation!('refresh-2')).state).toBe('queued');
    for (const resolve of pending) resolve();

    reload.mockRejectedValueOnce('disk busy');
    refresh.mockRejectedValueOnce('profile busy');
    const failedReload = await main.reload!({ scope: 'session' });
    const failedRefresh = await main.refresh!();
    refresh.mockRejectedValueOnce(new Error('profile broken'));
    const brokenRefresh = await main.refresh!();
    await vi.waitFor(async () => {
      expect(await main.operation!(failedReload.operationId)).toMatchObject({ state: 'failed', error: 'disk busy' });
      expect(await main.operation!(failedRefresh.operationId)).toMatchObject({
        state: 'failed',
        error: 'profile busy',
      });
      expect(await main.operation!(brokenRefresh.operationId)).toMatchObject({
        state: 'failed',
        error: 'profile broken',
      });
    });
  });

  it('gates a host reload behind exact approved revisions, refuses confirm, and runs an approved replay once', async () => {
    const reload = vi.fn(async () => ({ installed: [], removed: [], failed: [] }));
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: { reload, refresh: vi.fn() },
      failures: () => [{ scope: 'host', packageName: 'p', stage: 'load', reason: 'broken', at: 'now' }],
      assertActive: () => undefined,
    });
    const policy = namespace.approval!.reload!;
    expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true, conflictKey: 'self-improve:reload:host' });
    const revisions = { p: 'rev-2' };
    expect(await policy.applies!({ scope: 'host', expectedRevisions: revisions })).toBe(true);
    expect(await policy.applies!({ scope: 'session' })).toBe(false);
    expect(await policy.applies!({ scope: 'workspace' })).toBe(false);
    // An approval must name exact revisions: the agent is sent to status() before anyone is asked.
    expect(() => policy.applies!({ scope: 'host', confirm: true })).toThrow('expectedRevisions');
    expect(await policy.resolve!([{ scope: 'host', expectedRevisions: revisions, confirm: true }])).toEqual([
      { scope: 'host', expectedRevisions: revisions },
    ]);
    const card = await policy.describe(
      { scope: 'host', expectedRevisions: revisions },
      { arguments: [{ scope: 'host', expectedRevisions: revisions }] },
    );
    expect(card.summary).toContain('Some packages may succeed while others fail');
    expect(card.summary).toContain('stop-first');
    expect(card.details).toContainEqual({ label: 'Packages', value: 'p @ rev-2' });
    expect(card.details).toContainEqual({ label: 'Current failures', value: 'p (broken)' });
    expect(namespace.approval!.sync).toMatchObject({ conflictKey: 'self-improve:sync:host' });

    const main = namespace.bind(run('main')) as Members;
    await main.reload!({ scope: 'session' });
    await main.reload!({ scope: 'workspace', packages: ['p'] });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenLastCalledWith({ scope: 'workspace', packages: ['p'], sessionId: 'one' });
    const approved = namespace.bind({ ...run('main'), approvedCall: { approvalId: 'a1' } }) as Members;
    expect(await approved.reload!({ scope: 'host', expectedRevisions: revisions })).toMatchObject({
      scope: 'host',
      state: 'queued',
    });
    expect(reload).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenLastCalledWith({ scope: 'host', expectedRevisions: revisions, sessionId: 'one' });
  });

  it('splits sync from reload: each outcome carries the cross-hint, and status is read-only', async () => {
    const admitMessage = vi.fn();
    const sync = vi.fn(async () => ({
      syncedRoots: ['/home'],
      changedPackages: ['p'],
      reloadRecommended: true,
      advisory: "Synced updated build(s) for p; you might need to run selfImprove.reload({ scope: 'session' }).",
    }));
    const reload = vi.fn(async () => ({
      installed: ['p'],
      removed: [],
      failed: [],
      syncNeeded: true,
      advisory: 'Sync drift detected (sources changed). You might need to run selfImprove.sync().',
    }));
    const status = vi.fn(async () => ({ scope: 'session' as const, packages: [], syncNeeded: false }));
    const namespace = createSelfImproveNamespace({
      sessionId: 'one',
      service: { reload, refresh: vi.fn(), sync, status },
      failures: () => [],
      assertActive: () => undefined,
      admitMessage,
    });
    const main = namespace.bind(run('main')) as Members & {
      sync?: (input: unknown) => Promise<unknown>;
      status?: (input: unknown) => Promise<unknown>;
    };
    expect(await main.status!({ scope: 'session' })).toEqual({ scope: 'session', packages: [], syncNeeded: false });
    await main.sync!({ scope: 'session' });
    await main.reload!({ scope: 'session' });
    await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledTimes(2));
    const texts = admitMessage.mock.calls.map(([message]) => (message as { text: string }).text);
    expect(texts.some((text) => text.includes('you might need to run selfImprove.reload'))).toBe(true);
    expect(texts.some((text) => text.includes('You might need to run selfImprove.sync()'))).toBe(true);
    // Session calls run unattended; a host sync needs exact revisions too.
    await expect(main.sync!({ scope: 'host' })).rejects.toThrow('expectedRevisions');
  });
});

it('joins only resolved live service evidence in the requested scope without widening or activating', async () => {
  const session = { id: 's', level: 'session' as const };
  const workspace = { id: 'w', level: 'workspace' as const };
  const owner = { kind: 'package' as const, packageName: 'p', origin: 'unknown' as const };
  const service = { owner, name: 'shared', visibleFrom: session, public: true, description: 'secret', handle: vi.fn() };
  const fallback = { ...service, id: 'local', scope: session, provenance: 'session-local-fallback' as const };
  const services = vi.fn(() => ({
    scope: session,
    scopes: [session, workspace],
    packages: [],
    diagnostics: ['secret'],
    services: [
      fallback,
      { ...service, id: 'parent', scope: workspace },
      { ...service, id: 'adapter', name: 'adapter', scope: session },
    ],
    consumers: [{ id: 'child', name: 'child', scope: session, owner: { ...owner, packageName: 'child' } }],
    edges: [
      { consumer: 'child', service: 'parent', status: 'resolved' as const, name: 'shared', kind: 'follow' as const },
      { consumer: 'child', service: 'local', status: 'waiting' as const, name: 'shared' },
    ],
  }));
  const pkg = { packageName: 'p', loaded: 'old', built: 'new', changed: true };
  const reload = vi.fn();
  const sync = vi.fn();
  const main = createNamespace({
    sessionId: 'one',
    assertActive: vi.fn(),
    failures: () => [],
    services,
    service: {
      reload,
      sync,
      refresh: vi.fn(),
      status: async ({ scope }) => ({ scope, packages: [pkg], syncNeeded: false }),
    },
  }).bind(run('main')) as Members;
  const local = await main.status!({ scope: 'session' });
  expect(local.packages).toEqual([
    {
      ...pkg,
      liveServices: [
        { name: 'shared', ownerScope: 'session-local-fallback', dependents: [] },
        { name: 'adapter', ownerScope: 'session', dependents: [] },
      ],
    },
  ]);
  expect(local.advisory).toContain('Reload session');
  const parent = await main.status!({ scope: 'workspace' });
  expect(parent.packages).toEqual([
    {
      ...pkg,
      liveServices: [
        {
          name: 'shared',
          ownerScope: 'workspace',
          dependents: [{ packageName: 'child', scope: 'session', kind: 'follow' }],
        },
      ],
    },
  ]);
  expect(parent.advisory).toContain('reload workspace first');
  expect(await main.status!({ scope: 'host' })).toEqual({ scope: 'host', packages: [pkg], syncNeeded: false });
  expect(services).toHaveBeenCalledTimes(2);
  expect(reload).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});
