import {
  createPoServerHost,
  PO_HOST_SERVICES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_PAGE_CAPTURE_CONTRACT,
  PoServerScope,
  type PoHostContribution,
  type PoHostContributionActivation,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { probeInteractionCoverage } from '@agimon-ai/po-style-system-tooling';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { createStoryReviewLimiter, STORY_REVIEW_LIMITER_CONTRACT } from '../../src/services/storyReviewLimiter';

vi.mock('@agimon-ai/po-style-system-tooling', { spy: true });

it('publishes the Story limiter and follows a late host settings registry until withdrawal', async () => {
  const root = await PoServerScope.open('host');
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose: () => undefined }),
    context: { scope: 'host', homeDirectory: '/owner', onNotice: vi.fn() },
  });
  try {
    await root.serve({ host, platform: createNodePlatform() });
    if (!root.resolve(PO_PACKAGE_RESOURCE_CONTRACT)) await root.bind(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource);
    await root.install([serverPlugin]);
    expect(root.resolve(STORY_REVIEW_LIMITER_CONTRACT)).toBeDefined();
    const unregister = vi.fn();
    const register = vi.fn(
      (_descriptor: { interactionCoverage?: () => Promise<string> } & { id: string }) => unregister,
    );
    const remove = await root.bind(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, {
      register,
      registryRevision: 0,
      snapshot: () => [],
      lookup: () => undefined,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: 'story',
        defaultEnabled: false,
        maxModels: 1,
        maxFallbackModels: 2,
        requiresInput: 'image',
        triggers: ['artifact', 'on-demand'],
        defaultTrigger: 'artifact',
      }),
    );
    expect(probeInteractionCoverage).not.toHaveBeenCalled();
    vi.mocked(probeInteractionCoverage).mockRejectedValueOnce(new Error('Missing Chromium'));
    const probe = register.mock.calls[0]![0].interactionCoverage!;
    expect(await probe()).toBe('unsupported');
    expect(await probe()).toBe('unsupported');
    expect(probeInteractionCoverage).toHaveBeenCalledOnce();
    await remove();
    expect(unregister).toHaveBeenCalledOnce();
    const child = await PoServerScope.open('session', root);
    try {
      const capture = root.resolve(PO_PAGE_CAPTURE_CONTRACT);
      expect(capture).toMatchObject({ abiVersion: 1 });
      expect(child.resolve(PO_PAGE_CAPTURE_CONTRACT)).toBe(capture);
      await root.uninstall([serverPlugin.name]);
      expect(child.resolve(PO_PAGE_CAPTURE_CONTRACT)).toBeUndefined();
    } finally {
      await child.dispose();
    }
  } finally {
    await root.dispose();
    host.dispose();
  }
});

it('reserves at most two slots per session and three per host, skipping blocked and cancelled waiters', async () => {
  const limiter = createStoryReviewLimiter();
  const signal = new AbortController().signal;
  const first = await limiter.acquire('a', signal);
  const second = await limiter.acquire('a', signal);
  const admitted: string[] = [];
  const next = (id: string) =>
    limiter.acquire(id, signal).then((release) => {
      admitted.push(id);
      return release;
    });
  const queued = next('a');
  const third = await next('b');
  const cancelled = new AbortController();
  const aborted = limiter.acquire('b', cancelled.signal);
  const fourth = next('c');
  cancelled.abort();
  await expect(aborted).rejects.toBe(cancelled.signal.reason);
  await expect(limiter.acquire('a', cancelled.signal)).rejects.toBe(cancelled.signal.reason);
  expect(admitted).toEqual(['b']);
  third();
  third();
  const releaseFourth = await fourth;
  expect(admitted).toEqual(['b', 'c']);
  first();
  const releaseQueued = await queued;
  expect(admitted).toEqual(['b', 'c', 'a']);
  second();
  releaseFourth();
  releaseQueued();
});

it('follows a late-bound host services registry and honors aborted activation signals', async () => {
  const root = await PoServerScope.open('host');
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose: () => undefined }),
    context: { scope: 'host', homeDirectory: '/owner', onNotice: vi.fn() },
  });
  try {
    await root.serve({ host, platform: createNodePlatform() });
    if (!root.resolve(PO_PACKAGE_RESOURCE_CONTRACT)) await root.bind(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource);
    await root.install([serverPlugin]);
    expect(root.resolve(STORY_REVIEW_LIMITER_CONTRACT)).toBeDefined();

    const contributions: PoHostContribution[] = [];
    const registerHost = vi.fn((_owner: unknown, contribution: PoHostContribution) => {
      contributions.push(contribution);
      return () => undefined;
    });
    await root.bind(PO_HOST_SERVICES_CONTRACT, { register: registerHost });
    expect(registerHost).toHaveBeenCalledOnce();

    const unregister = vi.fn();
    const registerSetting = vi.fn(() => unregister);
    await root.bind(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, {
      register: registerSetting,
      registryRevision: 0,
      snapshot: () => [],
      lookup: () => undefined,
    });
    expect(registerSetting).toHaveBeenCalledOnce();

    const aborted = new AbortController();
    aborted.abort();
    const provideAborted = vi.fn(async () => vi.fn(async () => undefined));
    const abortedCleanup = await contributions[0]!.activate({
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: aborted.signal,
      host,
      provide: provideAborted,
    });
    expect(abortedCleanup).toBeUndefined();
    expect(provideAborted).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledOnce();

    const abortDuringProvide = new AbortController();
    const release = vi.fn(async () => undefined);
    const midAbortCleanup = await contributions[0]!.activate({
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: abortDuringProvide.signal,
      host,
      provide: async () => {
        abortDuringProvide.abort();
        return release;
      },
    });
    expect(midAbortCleanup).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(registerSetting).toHaveBeenCalledOnce();

    const liveController = new AbortController();
    let releaseLive: (() => Promise<void>) | undefined;
    const liveCleanup = await contributions[0]!.activate({
      scope: root as unknown as PoHostContributionActivation['scope'],
      signal: liveController.signal,
      host,
      provide: async (contract, value) => {
        releaseLive = await root.bind(contract, value);
        return releaseLive;
      },
    });
    expect(registerSetting).toHaveBeenCalledTimes(2);
    expect(root.resolve(STORY_REVIEW_LIMITER_CONTRACT)).toBeDefined();

    await liveCleanup?.();
    await releaseLive?.();
    expect(unregister).toHaveBeenCalledTimes(2);
  } finally {
    await root.dispose();
    host.dispose();
  }
});
