import { Context } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineServiceContract } from '../../src/schemas/serverScope';
import type { HeldLevel } from '../../src/server/pluginMount';
import { PoServerScope } from '../../src/server/serverScope';
import { borrowedBuild } from '../../src/server/serverScopeRollback';
import { ScopeShares } from '../../src/server/serverScopeShare';
import { scopePlugin } from '../support/effectPlugin';

describe('scope tree DI pool', () => {
  it('shares a build hub-wide until last release but isolates hubs, module tokens and effective builds', async () => {
    const host = await PoServerScope.open('host');
    const other = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', host);
      const left = await PoServerScope.open('session', workspace);
      const right = await PoServerScope.open('session', workspace);
      const plugin = { name: 'plugin' };
      const create = vi.fn(() => ({}));
      const dispose = vi.fn();
      const acquire = (scope: PoServerScope, owner = plugin, effectiveBuildIdentity = 'A') =>
        scope.share(owner, { effectiveBuildIdentity }).acquire('key', create, dispose);
      const leases = await Promise.all([host, workspace, left, right].map((scope) => acquire(scope)));
      expect(create).toHaveBeenCalledTimes(1);
      const value = leases[0]!.value;
      for (const lease of leases) expect(lease.value).toBe(value);
      expect((await acquire(other)).value).not.toBe(value);
      expect((await acquire(left, { ...plugin })).value).not.toBe(value);
      expect((await acquire(right, plugin, 'B')).value).not.toBe(value);
      for (const lease of leases.slice(1)) await lease.release();
      expect(dispose).not.toHaveBeenCalled();
      await leases[0]!.release();
      await leases[0]!.release();
      expect(dispose).toHaveBeenCalledExactlyOnceWith(value);
    } finally {
      await host.dispose();
      await other.dispose();
    }
  });

  it('releases an aborted acquisition without closing another generation’s pending value', async () => {
    const host = await PoServerScope.open('host');
    try {
      const controller = new AbortController();
      const owner = { name: 'consumer' };
      const dispose = vi.fn();
      const create = vi.fn(() => 'ready');
      const old = host.share(owner, { signal: controller.signal }).acquire('shared', create, dispose);
      const next = host.share(owner).acquire('shared', create, dispose);
      controller.abort(new Error('withdrawn'));
      await expect(old).rejects.toThrow('withdrawn');
      const lease = await next;
      expect(lease.value).toBe('ready');
      expect(create).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      await lease.release();
      expect(dispose).toHaveBeenCalledExactlyOnceWith('ready');
    } finally {
      await host.dispose();
    }
  });

  it('pins only requested injected versions and partitions authority and scope explicitly', async () => {
    const host = await PoServerScope.open('host');
    try {
      const session = await PoServerScope.open('session', host);
      const contract = defineServiceContract<string>('test/resource', { scope: 'host' });
      const unrelated = defineServiceContract<string>('test/unrelated', { scope: 'host' });
      const plugin = { name: 'consumer' };
      const create = () => ({});
      const release = await host.service().provide(contract, 'same');
      const open = () =>
        session.share(plugin, {
          injected: new Map([[contract.name, session.runtime.version(session.key, contract.name)]]),
        });
      const before = open();
      const options = { dependsOn: [contract] };
      const first = await before.acquire('key', create, undefined, options);
      await host.service().provide(unrelated, 'other');
      expect((await open().acquire('key', create, undefined, options)).value).toBe(first.value);
      await release();
      await host.service().provide(contract, 'same');
      expect((await open().acquire('key', create, undefined, options)).value).not.toBe(first.value);
      expect((await before.acquire('key', create, undefined, options)).value).toBe(first.value);
      await expect(before.acquire('key', create, undefined, { dependsOn: [unrelated] })).rejects.toThrow('Missing');
      const local = { scope: 'level' } as const;
      expect((await before.acquire('key', create, undefined, local)).value).not.toBe(
        (await host.share(plugin).acquire('key', create, undefined, local)).value,
      );
      const authority = async (authorityKey: string) =>
        (await before.acquire('key', create, undefined, { scope: 'authority', authorityKey })).value;
      expect(await authority('A')).not.toBe(await authority('B'));
    } finally {
      await host.dispose();
    }
  });

  it('retains old structural leases across overlap and fences exclusive reuse through physical disposal', async () => {
    const host = await PoServerScope.open('host');
    try {
      const session = await PoServerScope.open('session', host);
      const hub = new ScopeShares();
      const child = new ScopeShares(hub);
      const owner = { name: 'package' };
      const mount = (generationId: number, stopFirst = false) => {
        const share = hub.open<HeldLevel>(owner, host, [], { generationId, stopFirst });
        share.prepare!(['host']);
        const context = Context.empty();
        const withdraw = share.run({ context, levels: new Set(['host']), acquire: () => async () => {} });
        return { share, context, withdraw };
      };
      const descendant = child.open<HeldLevel>(owner, session, [host], {});
      const one = mount(1);
      one.share.commit!();
      const held = descendant.outer('host')[0]!;
      const release = held.acquire();
      expect(hub.structuralHolders(owner.name)).toEqual([session.label]);
      const two = mount(2);
      expect(descendant.outer('host')[0]!.context).toBe(two.context);
      expect(held.context).toBe(one.context);
      expect(hub.pool.heldCount).toBe(2);
      two.share.commit!();
      one.withdraw();
      expect(() => held.acquire()).toThrow('Unavailable');
      expect(() => one.share.disposed!()).toThrow('Structural leases');
      two.withdraw();
      two.share.disposed!();
      await release();
      expect(hub.structuralHolders(owner.name)).toEqual([]);
      expect(() => hub.assertRetired(owner.name)).toThrow('still held');
      expect(() => mount(3, true)).toThrow('Exclusive');
      one.share.disposed!();
      hub.assertRetired(owner.name);
      const replacement = mount(4, true);
      replacement.withdraw();
      replacement.share.disposed!();
      expect(hub.pool.heldCount).toBe(0);
      expect(hub.stores.size).toBe(0);
    } finally {
      await host.dispose();
    }
  });
});

it('bounds borrowed-build repeat suppression while keeping recently seen build pairs', () => {
  const name = 'recent';
  const plugin = scopePlugin(name);
  const requestedPlugin = scopePlugin(name);
  const notice = vi.fn();
  const borrow = (id: string) => borrowedBuild({ name: id, plugin, requestedPlugin }, 'session', 'host', notice);
  borrow('old');
  borrow('recent');
  for (let i = 0; i < 255; i++) {
    borrow('other-' + i);
    borrow('recent');
  }
  notice.mockClear();
  borrow('recent');
  expect(notice).not.toHaveBeenCalled();
  borrow('old');
  expect(notice).toHaveBeenCalledOnce();
});
