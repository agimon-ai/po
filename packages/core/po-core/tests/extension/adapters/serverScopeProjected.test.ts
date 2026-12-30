import { describe, expect, it, vi } from 'vitest';

import { PO_HOST_SERVICES_CONTRACT } from '../../../src/schemas/hostServices';
import { defineServiceContract, type PoServiceBindingMetadata } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { isProtectedServiceName, packageScope, trustedStorageOwners } from '../../../src/server/serverScopeAccess';

const metadata = (): PoServiceBindingMetadata => ({
  owner: { kind: 'package', packageName: 'observer', origin: 'unknown' },
  contracts: [],
});

const methods = ['follow', 'followLeased', 'followDeferredDestructive'] as const;

describe.each(['package', 'activation'] as const)('%s follower grants', (site) => {
  it.each(methods)('authorizes %s before subscribing and expires same-factory grants', async (method) => {
    const host = await PoServerScope.open('host');
    try {
      const owner = metadata();
      const stop = vi.fn();
      const own = vi.fn();
      const raw = { forCaller: vi.fn(() => ({ read: () => 'secret' })) };
      const subscribe = vi.fn((_contract: unknown, attach: (value: unknown) => void) => {
        attach(raw);
        return stop;
      });
      let token = Symbol();
      let open = true;
      const scope = packageScope(
        { ...host.service(), [method]: subscribe },
        owner,
        () => open,
        () => token,
        own,
        undefined,
        site,
      );
      const denied = vi.fn();
      for (const name of [
        'po/plugin-vault',
        'po/plugin-environment-vault',
        'po/vault-broker',
        'po/environment',
        'po/db',
        'po/db-readiness',
        'po/db-scoped',
        'po/db-sources',
        'po/transaction-factory',
      ]) {
        const tag = defineServiceContract(name, { scope: name === 'po/environment' ? 'session' : 'host' });
        scope[method]!(tag, denied)();
      }
      if (site === 'activation') scope[method]!(PO_HOST_SERVICES_CONTRACT, denied)();
      expect(denied).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      trustedStorageOwners.add(owner);
      const vault = defineServiceContract<{ read(): string }>('po/plugin-vault', { scope: 'host' });
      const reads: (() => string)[] = [];
      scope[method]!(vault, (service) => {
        expect(service).not.toHaveProperty('forCaller');
        reads.push(service.read);
      });
      expect(own).toHaveBeenCalledWith(stop);
      expect(reads[0]!()).toBe('secret');
      token = Symbol();
      expect(reads[0]).toThrow('expired');
      const deliver = subscribe.mock.calls[0]![1];
      deliver(raw);
      expect(reads[1]!()).toBe('secret');
      trustedStorageOwners.delete(owner);
      expect(reads[1]).toThrow('expired');
      deliver(raw);
      trustedStorageOwners.add(owner);
      open = false;
      expect(reads[1]).toThrow('expired');
      deliver(raw);
      expect(reads).toHaveLength(2);
    } finally {
      await host.dispose();
    }
  });
});

it('protects all projected names and private grants while leaving ordinary services public', () => {
  for (const name of [
    'po/vault',
    'po/vault-account',
    'po/vault-broker',
    'po/vault-environments',
    'po/environment-catalog',
    'po/environment-profile',
    'po/environment-mcp',
    'po/environment-mcp-admin',
    'po/plugin-vault',
    'po/plugin-environment-vault',
    'po/environment',
    PO_HOST_SERVICES_CONTRACT.key,
    'po/db-sources',
    'po/transaction-factory',
  ])
    expect(isProtectedServiceName(name), name).toBe(true);
  expect(isProtectedServiceName('example/public')).toBe(false);
});

it.each([
  ['po/environment-profile', 'session', '@agimon-ai/po-profile'],
  ['po/environment-mcp', 'session', '@agimon-ai/po-mcp'],
  ['po/environment-mcp-admin', 'host', '@agimon-ai/po-mcp'],
] as const)('blocks public lookup of %s without denying authorized projected reads', async (name, level, consumer) => {
  const scope = await PoServerScope.open(level);
  try {
    const raw = { read: () => 42 };
    const contract = defineServiceContract<typeof raw>(name, { scope: level });
    await scope.bind(contract, raw, {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'unknown' },
      contracts: [contract],
    });
    expect(scope.lookup(name)).toBeUndefined();
    expect(scope.resolve(contract)).toBe(raw);
    const reader = packageScope(
      scope.service(),
      {
        owner: { kind: 'package', packageName: consumer, origin: 'unknown' },
        contracts: [],
      },
      () => true,
      undefined,
      scope.service().own,
    );
    const projected = reader.resolve(contract);
    expect(projected).not.toBe(raw);
    expect(projected?.read()).toBe(42);
  } finally {
    await scope.dispose();
  }
});

it('throws instead of degrading followDeferredDestructive to un-fenced follow', async () => {
  const host = await PoServerScope.open('host');
  try {
    const base = host.service();
    const follow = vi.fn(() => () => undefined);
    const scoped = packageScope(
      { ...base, follow, followLeased: undefined, followDeferredDestructive: undefined },
      metadata(),
      () => true,
      undefined,
      vi.fn(),
    );
    const contract = defineServiceContract<{ ok: true }>('example/deferred', { scope: 'host' });
    expect(() => scoped.followDeferredDestructive!(contract, () => undefined)).toThrow(
      /does not support followDeferredDestructive/,
    );
    expect(follow).not.toHaveBeenCalled();
  } finally {
    await host.dispose();
  }
});

it('projects an admitted owner only, expiring namespace methods with the provider generation', async () => {
  const host = await PoServerScope.open('host');
  try {
    const owner = metadata();
    trustedStorageOwners.add(owner);
    const factory = vi.fn(async (name: string) => ({ read: () => name }));
    let token = Symbol();
    const scope = packageScope(
      { ...host.service(), resolve: <T>() => factory as unknown as T },
      owner,
      () => true,
      () => token,
      vi.fn(),
    );
    expect(scope.resolve(defineServiceContract('po/db', { scope: 'host' }))).toBeUndefined();
    const tag = defineServiceContract<Promise<{ read(): string }>>('po/db-scoped', { scope: 'host' });
    const handle = await scope.resolve(tag);
    expect(factory).toHaveBeenCalledWith('observer');
    expect(handle?.read()).toBe('observer');
    token = Symbol();
    expect(handle?.read).toThrow('expired');
  } finally {
    await host.dispose();
  }
});
