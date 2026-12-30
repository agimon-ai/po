import {
  createPoServerHost,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
  type PoHostContribution,
  type PoHostContributionActivation,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { LINT_LIMITER_CONTRACT } from '../../../src/schemas/contracts';

function makeRegistry() {
  const contributions: PoHostContribution[] = [];
  return {
    contributions,
    register: vi.fn((_owner: unknown, contribution: PoHostContribution) => {
      contributions.push(contribution);
      return () => {
        const idx = contributions.indexOf(contribution);
        if (idx >= 0) contributions.splice(idx, 1);
      };
    }),
  };
}

it('follows a late-bound host services registry and retires direct host bindings', async () => {
  const root = await PoServerScope.open('host');
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose: () => undefined }),
    context: { scope: 'host', homeDirectory: '/owner', onNotice: vi.fn() },
  });
  try {
    await root.serve({ host, platform: createNodePlatform() });
    await root.install([serverPlugin]);
    expect(root.resolve(LINT_LIMITER_CONTRACT)).toBeDefined();

    const unregister = vi.fn();
    const register = vi.fn(() => unregister);
    await root.bind(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, {
      register,
      registryRevision: 0,
      snapshot: () => [],
      lookup: () => undefined,
    });
    expect(register).toHaveBeenCalledOnce();

    const registry = makeRegistry();
    await root.bind(PO_HOST_SERVICES_CONTRACT, registry);
    expect(registry.register).toHaveBeenCalledOnce();

    const controller = new AbortController();
    let releaseProvided: (() => Promise<void>) | undefined;
    const activation: PoHostContributionActivation = {
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: controller.signal,
      host,
      provide: async (contract, value) => {
        releaseProvided = await root.bind(contract, value);
        return releaseProvided;
      },
    };
    const cleanup = await registry.contributions[0]!.activate(activation);
    expect(unregister).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledTimes(2);
    expect(root.resolve(LINT_LIMITER_CONTRACT)).toBeDefined();

    await cleanup?.();
    await releaseProvided?.();
    expect(unregister).toHaveBeenCalledTimes(2);
  } finally {
    await root.dispose();
    host.dispose();
  }
});

it('skips and rolls back registration when activation.signal is aborted', async () => {
  const root = await PoServerScope.open('host');
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose: () => undefined }),
    context: { scope: 'host', homeDirectory: '/owner', onNotice: vi.fn() },
  });
  try {
    await root.serve({ host, platform: createNodePlatform() });
    const registry = makeRegistry();
    await root.bind(PO_HOST_SERVICES_CONTRACT, registry);
    await root.install([serverPlugin]);
    expect(registry.register).toHaveBeenCalledOnce();

    const register = vi.fn(() => vi.fn());
    await root.bind(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, {
      register,
      registryRevision: 0,
      snapshot: () => [],
      lookup: () => undefined,
    });

    const aborted = new AbortController();
    aborted.abort();
    const provide = vi.fn(async () => vi.fn(async () => undefined));
    const cleanup = await registry.contributions[0]!.activate({
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: aborted.signal,
      host,
      provide,
    });
    expect(cleanup).toBeUndefined();
    expect(provide).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();

    const abortDuringProvide = new AbortController();
    const release = vi.fn(async () => undefined);
    const cleanupDuringProvide = await registry.contributions[0]!.activate({
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: abortDuringProvide.signal,
      host,
      provide: async () => {
        abortDuringProvide.abort();
        return release;
      },
    });
    expect(cleanupDuringProvide).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(register).not.toHaveBeenCalled();
  } finally {
    await root.dispose();
    host.dispose();
  }
});
