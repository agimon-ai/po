import { describe, expect, it, vi } from 'vitest';

import {
  createScopeReloadController,
  refreshWithRecovery,
  replacesHostDatabase,
  createWatchedReloads,
  type ScopeReloadHandlers,
} from '../../src/builders/server/scopeReloadController';

it('defers a live database replacement or adapter remount, while allowing initial and unrelated installs', () => {
  const database = '@agimon-ai/po-db';
  const live = [database, '@agimon-ai/po-user-feedback'];
  expect(replacesHostDatabase([database], [], () => undefined)).toBe(false);
  expect(replacesHostDatabase([database], live, () => undefined)).toBe(true);
  expect(replacesHostDatabase(['adapter'], live, () => new Set([database]))).toBe(true);
  expect(replacesHostDatabase(['other'], live, () => new Set(['consumer']))).toBe(false);
});

function createHandlers(overrides: Partial<ScopeReloadHandlers> = {}): {
  handlers: ScopeReloadHandlers;
  calls: string[];
  telemetryEvents: { source: string; roots: number; durationMs: number }[];
} {
  const calls: string[] = [];
  const telemetryEvents: { source: string; roots: number; durationMs: number }[] = [];
  const handlers: ScopeReloadHandlers = {
    trackJob: async (name, run) => {
      calls.push(`track:${name}`);
      return run();
    },
    invalidateCaches: () => {
      calls.push('invalidate');
    },
    readSyncRevision: async () => 'revision-1',
    refreshGlobalBuilds: async () => {
      calls.push('refreshGlobalBuilds');
    },
    globalRoot: '/global',
    checkHostScope: async (root) => {
      calls.push(`checkHost:${root}`);
    },
    listServedWorkspaces: () => [
      { id: 'ws-1', root: '/ws/one', name: 'One' },
      { id: 'ws-2', root: '/ws/two' },
    ],
    checkWorkspaceScope: async (workspace) => {
      calls.push(`checkWorkspace:${workspace.id}:${workspace.root}`);
    },
    retryFailedAdmissions: async () => {
      calls.push('retryAdmissions');
    },
    refreshSessionSettings: async () => {
      calls.push('refreshSettings');
    },
    recordScopeCheck: async (event) => {
      telemetryEvents.push(event);
    },
    syncCheckpoint: async (root, label, requestSync) => {
      calls.push(`syncCheckpoint:${root}:${label}:${String(requestSync)}`);
    },
    workspaceLabel: (root, name) => name ?? root,
    ...overrides,
  };
  return { handlers, calls, telemetryEvents };
}

describe('scopeReloadController', () => {
  it('rejects checkAllScopes before bind instead of silently succeeding', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    await expect(controller.checkAllScopes('upm')).rejects.toThrow('Scope reload controller is not bound yet.');
  });

  it('replays a watched change that arrived before bind', async () => {
    const notices: string[] = [];
    const controller = createScopeReloadController({ notice: (message) => notices.push(message), now: () => 100 });
    const { handlers, calls, telemetryEvents } = createHandlers();

    controller.pickUpChange('watch');
    controller.bind(handlers);

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(calls).toEqual([
      'track:scope_check',
      'invalidate',
      'refreshGlobalBuilds',
      'checkHost:/global',
      'checkWorkspace:ws-1:/ws/one',
      'checkWorkspace:ws-2:/ws/two',
      'retryAdmissions',
      'refreshSettings',
      'syncCheckpoint:/global:The host scope:false',
      'syncCheckpoint:/ws/one:One:false',
      'syncCheckpoint:/ws/two:/ws/two:false',
    ]);
    expect(telemetryEvents).toEqual([
      { source: 'watch', roots: 3, durationMs: 0, preparationMs: 0, hostMs: 0, workspacesMs: 0, sessionsMs: 0 },
    ]);
    expect(notices).toEqual([]);
  });

  it('coordinates scope checks and read-only sync checkpoints on pickUpSync', async () => {
    const notices: string[] = [];
    let tick = 10;
    const controller = createScopeReloadController({
      notice: (message) => notices.push(message),
      now: () => {
        const current = tick;
        tick += 6.25;
        return current;
      },
    });
    const { handlers, calls, telemetryEvents } = createHandlers();
    controller.bind(handlers);

    await controller.pickUpSync('upm');

    expect(calls).toEqual([
      'track:scope_check',
      'invalidate',
      'refreshGlobalBuilds',
      'checkHost:/global',
      'checkWorkspace:ws-1:/ws/one',
      'checkWorkspace:ws-2:/ws/two',
      'retryAdmissions',
      'refreshSettings',
      'syncCheckpoint:/global:The host scope:false',
      'syncCheckpoint:/ws/one:One:false',
      'syncCheckpoint:/ws/two:/ws/two:false',
    ]);
    expect(telemetryEvents).toEqual([
      { source: 'upm', roots: 3, durationMs: 25, preparationMs: 6, hostMs: 6, workspacesMs: 6, sessionsMs: 6 },
    ]);
    expect(notices).toEqual([]);
  });

  it('deduplicates pointer notifications, but not edits, app changes, manual sync or explicit checks', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let revision = 'one';
    const refresh = vi.fn(async () => {});
    const { handlers } = createHandlers({ readSyncRevision: async () => revision, refreshGlobalBuilds: refresh });
    const publish = vi.fn(async (run: () => Promise<void>) => run());
    controller.bind({ ...handlers, publish });

    await controller.pickUpSync();
    await controller.checkAllScopes('sync-pointer');
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    revision = 'manual-sync';
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(2);
    for (const source of ['watch', 'revalidate', 'sync', 'upm'] as const) await controller.checkAllScopes(source);
    expect(refresh).toHaveBeenCalledTimes(6);
    expect(publish).toHaveBeenCalledTimes(6);
  });

  it('skips a staged pointer without marking it checked, so a later pickup still runs the full pass', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let staged = true;
    const refresh = vi.fn(async () => {});
    const { handlers, calls } = createHandlers({
      readSyncRevision: async () => 'foreign-sync',
      refreshGlobalBuilds: refresh,
      isStagedPointer: () => staged,
    });
    controller.bind(handlers);

    // Another process's po sync after the first pickup: no scope pass.
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).not.toHaveBeenCalled();
    expect(calls).toEqual(['track:scope_check']);

    // An explicit reload's pickup is never staged and applies the same revision.
    await controller.pickUpSync('sync');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls).toContain('checkHost:/global');
    expect(calls).toContain('refreshSettings');

    // The staged skip did not mark the revision checked; the applied pass did.
    staged = false;
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('runs a pointer pass for a revision that was only skipped as staged', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let staged = true;
    const refresh = vi.fn(async () => {});
    const { handlers } = createHandlers({
      readSyncRevision: async () => 'staged-sync',
      refreshGlobalBuilds: refresh,
      isStagedPointer: () => staged,
    });
    controller.bind(handlers);
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).not.toHaveBeenCalled();
    staged = false;
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('skips a duplicate pointer queued during a successful pass', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let release!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { handlers } = createHandlers({ refreshGlobalBuilds: refresh });
    controller.bind(handlers);
    const first = controller.checkAllScopes('sync');
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const duplicate = controller.checkAllScopes('sync-pointer');
    release();
    await Promise.all([first, duplicate]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('preserves trailing passes and real edits batched behind a duplicate pointer', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let revision = 'one';
    const releases: (() => void)[] = [];
    const refresh = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
    const { handlers } = createHandlers({ readSyncRevision: async () => revision, refreshGlobalBuilds: refresh });
    controller.bind(handlers);
    const first = controller.checkAllScopes('sync');
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const duplicate = controller.checkAllScopes('sync-pointer');
    const edit = controller.checkAllScopes('watch');
    releases.shift()!();
    await first;
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    revision = 'two';
    const trailing = controller.checkAllScopes('sync-pointer');
    releases.shift()!();
    await Promise.all([duplicate, edit]);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
    releases.shift()!();
    await trailing;
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('recovers a thrown publication without another build or repeating scope work', async () => {
    const notice = vi.fn();
    const controller = createScopeReloadController({ notice });
    const publish = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue(true);
    const { handlers, calls } = createHandlers({
      refreshGlobalBuilds: () =>
        refreshWithRecovery(
          publish,
          () => true,
          async () => true,
          notice,
        ),
    });
    controller.bind(handlers);
    await controller.checkAllScopes('watch');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledWith('Web build check failed: transient');
    await controller.checkAllScopes('sync-pointer');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(calls.filter((call) => call === 'refreshSettings')).toHaveLength(1);
  });

  it('bounds failures and retries only publication on the same pointer after exhaustion', async () => {
    const controller = createScopeReloadController({ notice: vi.fn() });
    const publish = vi.fn(async () => false);
    const { handlers, calls } = createHandlers({
      refreshGlobalBuilds: () =>
        refreshWithRecovery(
          publish,
          () => true,
          async () => true,
          vi.fn(),
        ),
    });
    controller.bind(handlers);
    await controller.checkAllScopes('sync-pointer');
    expect(publish).toHaveBeenCalledTimes(3);
    const applied = calls.filter((call) => !call.startsWith('track:'));
    expect(applied).toContain('refreshSettings');
    publish.mockResolvedValue(true);
    await controller.checkAllScopes('sync-pointer');
    await controller.checkAllScopes('sync-pointer');
    expect(publish).toHaveBeenCalledTimes(4);
    expect(calls.filter((call) => !call.startsWith('track:'))).toEqual(applied);
  });

  it('clears earlier success when a watch refresh fails on an unchanged pointer', async () => {
    const controller = createScopeReloadController({ notice: vi.fn() });
    const refresh = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true);
    const { handlers, calls } = createHandlers({ refreshGlobalBuilds: refresh });
    controller.bind(handlers);
    await controller.checkAllScopes('sync-pointer');
    await controller.checkAllScopes('watch');
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(calls.filter((call) => call === 'refreshSettings')).toHaveLength(2);
  });

  it('does not apply an explicit sync through a delayed pointer event, but accepts the next build', async () => {
    const controller = createScopeReloadController({ notice: vi.fn() });
    let revision = 'staged';
    const { handlers, calls } = createHandlers({
      readSyncRevision: async () => revision,
      isStagedPointer: (value) => value === 'staged',
    });
    controller.bind(handlers);
    await controller.checkAllScopes('sync-pointer');
    expect(calls).toEqual(['track:scope_check']);
    revision = 'next';
    await controller.checkAllScopes('sync-pointer');
    expect(calls).toContain('refreshSettings');
  });
  it.each(['generation', 'pointer'])('abandons recovery after a newer %s', async (changed) => {
    const publish = vi.fn(async () => false);
    let current = true;
    const recovered = await refreshWithRecovery(
      publish,
      () => current,
      async () => {
        current = changed !== 'generation';
        return changed !== 'pointer';
      },
      vi.fn(),
    );
    expect(recovered).toBe(false);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not commit a failed pass or suppress notifications with an unknown pointer', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    const refresh = vi.fn().mockRejectedValueOnce(new Error('failed')).mockResolvedValue(undefined);
    const { handlers } = createHandlers({ refreshGlobalBuilds: refresh });
    controller.bind(handlers);
    await expect(controller.checkAllScopes('sync-pointer')).rejects.toThrow('failed');
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(2);
    controller.bind({ ...handlers, readSyncRevision: async () => undefined });
    await controller.checkAllScopes('sync-pointer');
    await controller.checkAllScopes('sync-pointer');
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it('reports telemetry and reload errors through notice without crashing', async () => {
    const notices: string[] = [];
    const controller = createScopeReloadController({ notice: (message) => notices.push(message) });
    const { handlers } = createHandlers({
      recordScopeCheck: async () => {
        throw new Error('telemetry offline');
      },
      syncCheckpoint: async () => {
        throw new Error('checkpoint unreadable');
      },
    });
    controller.bind(handlers);

    controller.pickUpChange('watch');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(notices).toContain('scope check telemetry failed: Error: telemetry offline');
    expect(notices).toContain('Extension reload failed: checkpoint unreadable');
  });

  it('skips workspace checks and session refreshes when host scope check is deferred or failed, and retries on next pointer', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let hostOutcome: { status: 'deferred' | 'failed' | 'updated' } = { status: 'deferred' };
    const { handlers, calls } = createHandlers({
      checkHostScope: async (root) => {
        calls.push(`checkHost:${root}:${hostOutcome.status}`);
        return hostOutcome;
      },
      refreshSessionSettings: async (scope) => {
        calls.push(
          `refreshSettings:hostBlocked=${String(scope.hostBlocked)}:blocked=[${[...scope.blockedWorkspaceIds].join(',')}]`,
        );
      },
    });
    controller.bind(handlers);

    await controller.checkAllScopes('sync-pointer');
    expect(calls).not.toContain('checkWorkspace:ws-1:/ws/one');
    expect(calls).not.toContain('checkWorkspace:ws-2:/ws/two');
    expect(calls).not.toContain('retryAdmissions');
    expect(calls.some((entry) => entry.startsWith('refreshSettings:'))).toBe(false);

    // Same revision must not be skipped after a deferred host check.
    calls.length = 0;
    hostOutcome = { status: 'failed' };
    await controller.checkAllScopes('sync-pointer');
    expect(calls).toContain('checkHost:/global:failed');
    expect(calls.some((entry) => entry.startsWith('refreshSettings:'))).toBe(false);

    // Once host scope updates, workspaces and sessions proceed and the revision commits.
    calls.length = 0;
    hostOutcome = { status: 'updated' };
    await controller.checkAllScopes('sync-pointer');
    expect(calls).toContain('checkHost:/global:updated');
    expect(calls).toContain('checkWorkspace:ws-1:/ws/one');
    expect(calls).toContain('checkWorkspace:ws-2:/ws/two');
    expect(calls).toContain('refreshSettings:hostBlocked=false:blocked=[]');

    // Now the committed revision deduplicates a repeat pointer.
    calls.length = 0;
    await controller.checkAllScopes('sync-pointer');
    expect(calls).toEqual(['track:scope_check']);
  });

  it('keeps a deferred workspace pending while letting its sibling proceed, then retries the latest revision once unblocked', async () => {
    const controller = createScopeReloadController({ notice: () => {} });
    let revision = 'rev-1';
    let ws1Busy = true;
    const seenRevisions: string[] = [];
    const refreshScopes: { hostBlocked: boolean; blocked: string[] }[] = [];
    const { handlers } = createHandlers({
      readSyncRevision: async () => revision,
      checkHostScope: async () => ({ status: 'unchanged' as const }),
      checkWorkspaceScope: async (workspace) => {
        seenRevisions.push(`${workspace.id}@${revision}`);
        if (workspace.id === 'ws-1' && ws1Busy) return { status: 'deferred' as const };
        return { status: 'updated' as const };
      },
      refreshSessionSettings: async (scope) => {
        refreshScopes.push({ hostBlocked: scope.hostBlocked, blocked: [...scope.blockedWorkspaceIds] });
      },
    });
    controller.bind(handlers);

    // Pass 1: ws-1 is busy in a tool round; ws-2 proceeds while ws-1 stays blocked.
    await controller.checkAllScopes('sync-pointer');
    expect(refreshScopes).toEqual([{ hostBlocked: false, blocked: ['ws-1'] }]);

    // Overlapping update arrives while ws-1 is still busy: ws-2 picks up rev-2, ws-1 still blocked.
    revision = 'rev-2';
    await controller.checkAllScopes('sync-pointer');
    expect(refreshScopes).toEqual([
      { hostBlocked: false, blocked: ['ws-1'] },
      { hostBlocked: false, blocked: ['ws-1'] },
    ]);

    // Tool releases on ws-1: deferred retry checks the latest revision (rev-2) and unblocks ws-1.
    ws1Busy = false;
    await controller.pickUpSync('upm');
    expect(seenRevisions).toContain('ws-1@rev-2');
    expect(refreshScopes).toEqual([
      { hostBlocked: false, blocked: ['ws-1'] },
      { hostBlocked: false, blocked: ['ws-1'] },
      { hostBlocked: false, blocked: [] },
    ]);
  });

  it('reloads only the named packages on a targeted pickup, without a host-wide session refresh', async () => {
    const filters: (string[] | undefined)[] = [];
    const sessionPackages: string[][] = [];
    const { handlers, calls } = createHandlers({
      checkHostScope: async (_root, packages) => {
        filters.push(packages === undefined ? undefined : [...packages]);
        return { status: 'updated' };
      },
      checkWorkspaceScope: async (_workspace, packages) => {
        filters.push(packages === undefined ? undefined : [...packages]);
        return { status: 'unchanged' };
      },
      listServedWorkspaces: () => [{ id: 'ws-1', root: '/ws-1' }],
      refreshSessionPackages: async (packages) => {
        sessionPackages.push([...packages]);
      },
      invalidatePackages: () => calls.push('invalidatePackages'),
    });
    const controller = createScopeReloadController({ notice: () => {} });
    controller.bind(handlers);
    controller.pickUpPackages(['@agimon-ai/po-example'], 'watch');
    await vi.waitFor(() => expect(sessionPackages).toEqual([['@agimon-ai/po-example']]));
    expect(filters).toEqual([['@agimon-ai/po-example'], ['@agimon-ai/po-example']]);
    expect(calls).toContain('invalidatePackages');
    expect(calls).not.toContain('refreshSettings');
    expect(calls).not.toContain('invalidate');
  });
});

describe('watched session readiness', () => {
  it('drops a stale boundary without waiting, retaining full intent through a narrower pass and sync', async () => {
    let artifacts = {};
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mounted = vi.fn();
    const finished = vi.fn();
    const queue = createWatchedReloads(
      () => artifacts,
      () => 'ws',
      async (_, ticket) => {
        await gate;
        if (ticket.beginReconcile()) mounted(ticket.packages);
        finished();
      },
    );
    const clear = { hostBlocked: false, blockedWorkspaceIds: new Set<string>() };
    queue.start()(clear);
    queue.enqueue('s', artifacts);
    const settle = queue.start();
    release();
    await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
    settle({ ...clear, blockedWorkspaceIds: new Set(['ws']) });
    queue.enqueue('s', artifacts);
    const only = new Set(['a']);
    queue.start(only)(clear);
    queue.enqueue('s', artifacts, only);
    await Promise.resolve();
    expect(finished).toHaveBeenCalledOnce();
    const syncing = queue.start();
    queue.invalidate();
    syncing(clear);
    queue.enqueue('s', artifacts);
    await Promise.resolve();
    expect(finished).toHaveBeenCalledOnce();
    expect(mounted).not.toHaveBeenCalled();
    queue.start()(clear);
    queue.enqueue('s', artifacts);
    await vi.waitFor(() => expect(mounted).toHaveBeenCalledExactlyOnceWith(undefined));
    queue.enqueue('s', artifacts);
    artifacts = {};
    await Promise.resolve();
    expect(mounted).toHaveBeenCalledOnce();
  });

  it('unions targets until one pass covers both, and never publishes a throwing pass', async () => {
    const artifacts = {};
    const mounted = vi.fn();
    const queue = createWatchedReloads(
      () => artifacts,
      () => 'ws',
      async (_, ticket) => {
        if (ticket.beginReconcile()) mounted(ticket.packages);
      },
    );
    const controller = createScopeReloadController({ notice: vi.fn() });
    controller.bind(
      createHandlers({
        onPassStarted: queue.start,
        refreshGlobalBuilds: async () => {
          throw new Error('invalid build');
        },
      }).handlers,
    );
    await expect(controller.checkAllScopes('watch')).rejects.toThrow('invalid build');
    queue.enqueue('s', artifacts, new Set(['a']));
    const clear = { hostBlocked: false, blockedWorkspaceIds: new Set<string>() };
    queue.start(new Set(['b']))(clear);
    queue.enqueue('s', artifacts, new Set(['b']));
    expect(mounted).not.toHaveBeenCalled();
    queue.start(new Set(['a', 'b']))(clear);
    queue.enqueue('s', artifacts, new Set(['b']));
    await vi.waitFor(() => expect(mounted).toHaveBeenCalledExactlyOnceWith(new Set(['a', 'b'])));
  });
});
