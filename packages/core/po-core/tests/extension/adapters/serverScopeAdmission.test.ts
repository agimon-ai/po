import { expect, it, vi } from 'vitest';

import { defineServerQuery, defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { scopePlugin } from '../../support/effectPlugin';

const tag = defineServiceContract<number>('test/late', { scope: 'session' });
const declaration = {
  packageName: 'consumer',
  entry: './index.ts',
  module: '/consumer.mjs',
  scopes: ['session' as const],
  owners: [],
  required: true,
};
const replacement = {
  declaration,
  plugin: scopePlugin('consumer', undefined, { inject: [PO_SERVER_SCOPE_CONTRACT, tag] }),
};

it.each([true, false])('discovers a provider anywhere in a required batch (reverse %s)', async (reverse) => {
  const scope = await PoServerScope.open('session');
  try {
    await scope.install([scopePlugin('consumer')]);
    const batch = [
      replacement,
      scopePlugin('provider', async (view) => {
        await view.provide(tag, 1);
      }),
    ];
    await scope.install(reverse ? batch.reverse() : batch);
    expect(scope.outcomes(['consumer'])[0]?.status).toBe('installed');
  } finally {
    await scope.dispose();
  }
});

it('rejects required pending replacements and cancels late retry', async () => {
  const scope = await PoServerScope.open('session');
  try {
    await scope.install([scopePlugin('consumer')]);
    await expect(scope.install([replacement], { factoryTimeoutMs: 20 })).rejects.toThrow('still waits');
    await scope.bind(tag, 1);
    await scope.install([]);
    expect(scope.loadedPackages()[0]?.reloadIdentity).toBeNull();
  } finally {
    await scope.dispose();
  }
});

it('aborts a provider reload when a descendant rejects its staged value', async () => {
  const root = await PoServerScope.open('host');
  const child = await PoServerScope.open('session', root);
  const service = defineServiceContract<number>('test/root', { scope: 'host' });
  const provider = (value: number) =>
    scopePlugin(
      'provider',
      async (view) => {
        await view.provide(service, value);
      },
      { level: 'host' },
    );
  try {
    await root.install([provider(1)]);
    await child.install([
      scopePlugin(
        'child',
        (view) => {
          if (view.resolve(service) === 2) throw new Error('rejected staged value');
        },
        { inject: [service] },
      ),
    ]);
    await expect(root.reload([provider(2)])).rejects.toThrow();
    expect(child.resolve(service)).toBe(1);
    await root.reload([provider(3)]);
    expect(child.resolve(service)).toBe(3);
  } finally {
    await root.dispose();
  }
});

it('wakes a required replacement on external arrival before its deadline', async () => {
  const scope = await PoServerScope.open('session');
  try {
    await scope.install([scopePlugin('consumer')]);
    const pending = scope.install([replacement], { factoryTimeoutMs: 600 });
    await vi.waitFor(() => expect(scope.outcomes(['consumer'])[0]?.status).toBe('active_with_pending_replacement'));
    await scope.bind(tag, 7);
    await pending;
    expect(scope.outcomes(['consumer'])[0]?.status).toBe('installed');
  } finally {
    await scope.dispose();
  }
});

it('keeps query registrations private until the entire reload commits, discarding aborted answers', async () => {
  const scope = await PoServerScope.open('session');
  const query = defineServerQuery<void, string>('test/query');
  const answer = (value: string) =>
    scopePlugin('answer', (view) => {
      view.answer(query, () => value);
      expect(view.ask(query, undefined)).toBe(value);
    });
  try {
    await scope.install([answer('old')]);
    const failing = scopePlugin('fault', () => {
      expect(scope.ask(query, undefined)).toBe('old');
      throw new Error('abort');
    });
    await expect(scope.reload([answer('aborted'), failing])).rejects.toThrow('abort');
    expect(scope.ask(query, undefined)).toBe('old');
    await scope.reload([answer('new')]);
    expect(scope.ask(query, undefined)).toBe('new');
  } finally {
    await scope.dispose();
  }
});

it.each([false, true])('fences a late change to a previously present/absent read (%s)', async (absent) => {
  const scope = await PoServerScope.open('session');
  const read = defineServiceContract<number>('test/read', { scope: 'session' });
  const publish = (n: number) =>
    scopePlugin('write', async (view) => {
      await view.provide(tag, n);
    });
  try {
    const release = absent ? undefined : await scope.bind(read, 1);
    await scope.install([publish(1)]);
    const reader = scopePlugin(
      'reader',
      (view) => {
        view.resolve(read);
      },
      { inject: absent ? [] : [read] },
    );
    const mutate = scopePlugin('mutate', async () => {
      await release?.();
      await scope.bind(read, 2);
    });
    await expect(scope.reload([publish(2), reader, mutate])).rejects.toThrow(/structural/i);
    expect(scope.resolve(tag)).toBe(1);
  } finally {
    await scope.dispose();
  }
});

it('allows publication callbacks to enter the scope queue and publishes withdrawal', async () => {
  const scope = await PoServerScope.open('session');
  const events: string[] = [];
  try {
    scope.setPublicationCoordinator({
      onScopeMutation: async ({ mutationOrigin, outcomes }) => {
        events.push(mutationOrigin + ':' + outcomes[0]?.status);
        if (mutationOrigin === 'explicit_install') await scope.uninstall(['one']);
      },
    });
    await scope.install([scopePlugin('one')]);
    await vi.waitFor(() => expect(events).toEqual(['explicit_install:installed', 'withdrawal:withdrawn']));
  } finally {
    await scope.dispose();
  }
});

it('retires an exclusive root before dependency-triggered remount', async () => {
  const scope = await PoServerScope.open('session');
  const events: string[] = [];
  const provider = (n: number) =>
    scopePlugin('provider', async (view) => {
      await view.provide(tag, n);
    });
  const reader = scopePlugin(
    'reader',
    (view) => {
      const value = view.resolve(tag);
      events.push('start:' + value);
      return () => {
        events.push('stop:' + value);
      };
    },
    { inject: [tag] },
  );
  const exclusive = {
    ...reader,
    session: { ...reader.session!, roots: reader.session!.roots.map((root) => ({ ...root, exclusive: true })) },
  };
  try {
    await scope.install([provider(1), exclusive]);
    await scope.install([provider(2)]);
    await vi.waitFor(() => expect(events).toEqual(['start:1', 'stop:1', 'start:2']));
  } finally {
    await scope.dispose();
  }
});

it('publishes autonomous probation rollback after restoring the confirmed generation', async () => {
  const scope = await PoServerScope.open('session');
  const onScopeMutation = vi.fn(async () => {});
  try {
    const reader = () => scopePlugin('reader');
    await scope.install([reader()]);
    await scope.install(
      [
        {
          plugin: reader(),
          declaration: { ...declaration, packageName: 'reader', contentRevision: '.po-snapshots/bad' },
        },
      ],
      { probation: { defectThreshold: 1 } },
    );
    scope.setPublicationCoordinator({ onScopeMutation });
    expect(scope.lifecycleCounts()).toMatchObject({ probation: 1, quarantine: 0 });
    expect(scope.recordAttributedRejection('reader', 'bad')).toBe(true);
    await vi.waitFor(() =>
      expect(onScopeMutation).toHaveBeenCalledWith({
        mutationOrigin: 'probation_rollback',
        outcomes: [expect.objectContaining({ packageName: 'reader', status: 'installed' })],
      }),
    );
    expect(scope.lifecycleCounts().quarantine).toBe(1);
  } finally {
    await scope.dispose();
  }
});

it('does not roll back committed candidates when a settlement observer throws', async () => {
  const scope = await PoServerScope.open('session');
  const onPackageFailed = vi.fn();
  const onNotice = vi.fn();
  try {
    await scope.install([scopePlugin('writer')]);
    await scope.reload(
      [
        scopePlugin('writer', async (view) => {
          await view.provide(tag, 2);
        }),
      ],
      {
        onPackageFailed,
        onNotice,
        onPackageSettled() {
          throw new Error('observer failed');
        },
      },
    );
    expect(onNotice).toHaveBeenCalledWith('observer failed');
    expect(onPackageFailed).not.toHaveBeenCalled();
    expect(scope.resolve(tag)).toBe(2);
  } finally {
    await scope.dispose();
  }
});

it('counts only local probation and unresolved retirement state, not child generations', async () => {
  const root = await PoServerScope.open('host');
  const scope = await PoServerScope.open('session', root);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const idle = { probation: 0, quarantine: 0, unresolvedRetirements: 0 };
  try {
    await scope.install([scopePlugin('reader', () => () => held)]);
    expect(scope.lifecycleCounts()).toEqual(idle);
    await scope.install([scopePlugin('reader')]);
    expect(scope.lifecycleCounts()).toEqual({ ...idle, probation: 1, unresolvedRetirements: 1 });
    expect(root.lifecycleCounts()).toEqual(idle);
    release();
    await vi.waitFor(() => expect(scope.lifecycleCounts().unresolvedRetirements).toBe(0));
    await scope.install([scopePlugin('reader')], { probation: { windowMs: 0 } });
    expect(scope.lifecycleCounts().probation).toBe(1);
  } finally {
    release();
    await root.dispose();
  }
});
