import type { FileSystem } from '@agimon-ai/po-agent/env';
import { getAgentDir, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect, Path } from 'effect';
import { expect, it, vi } from 'vitest';

import type { PoPiExtensionSupport } from '../../../../src/schemas/piExtensionSupport';
import { createNodeModelDependencies } from '../../../../src/services/nodeModelDependencies';
import type { HeadlessSessionHostOptions } from '../../../../src/systems/main/types/headlessSessionHost';

it('uses injected support without loading Pi extensions when disabled or absent', async () => {
  const factory = vi.fn();
  const piExtensionSupport = {
    resolveProviderPackageEntries: vi.fn(async () => []),
    preload: vi.fn(async () => factory),
  };
  const modelRuntime = {} as ModelRuntime;
  const options = {
    cwd: '/project',
    modelSettings: { packages: ['/fixture'] },
    platform: { path: Effect.runSync(Effect.provide(Path.Path, Path.layer)), env: () => ({}) },
  } as unknown as HeadlessSessionHostOptions;
  expect((await createNodeModelDependencies(options, { modelRuntime })).piExtensions).toBeUndefined();
  expect(
    (await createNodeModelDependencies({ ...options, piExtensions: false }, { modelRuntime, piExtensionSupport }))
      .piExtensions,
  ).toBeUndefined();
  expect(piExtensionSupport.resolveProviderPackageEntries).not.toHaveBeenCalled();
  expect(piExtensionSupport.preload).not.toHaveBeenCalled();
  expect((await createNodeModelDependencies(options, { modelRuntime, piExtensionSupport })).piExtensions).toBe(factory);
  expect(piExtensionSupport.preload).toHaveBeenCalledWith(expect.objectContaining({ models: modelRuntime }));
});

it('keeps workspace admission separate even when sessions use the same Node model runtime', async () => {
  const close = vi.fn(async () => {});
  const bindProviderSession = vi.fn<NonNullable<PoPiExtensionSupport['bindProviderSession']>>(() => close);
  const piExtensionSupport: PoPiExtensionSupport = {
    resolveProviderPackageEntries: async () => [],
    preload: async () => undefined,
    bindProviderSession,
  };
  const runtime = {} as ModelRuntime;
  const overrides = { hostModelRuntime: { runtime, agentDir: getAgentDir(), extensionPaths: [] }, piExtensionSupport };
  const options = (workspaceId: string) =>
    ({
      cwd: `/workspace/${workspaceId}`,
      workspaceId,
      configHomeDirectory: '/admitted-home',
      environment: {
        PATH: `/bin/${workspaceId}`,
        PO_SESSION_TEMP_DIR: `/temp/${workspaceId}`,
        PO_SESSION_ARTIFACT_DIR: `/artifacts/${workspaceId}`,
      },
      platform: {
        homeDirectory: '/host-home',
        path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
        env: () => ({}),
      },
    }) as unknown as HeadlessSessionHostOptions;
  const [first, second] = await Promise.all([
    createNodeModelDependencies(options('first'), overrides),
    createNodeModelDependencies(options('second'), overrides),
  ]);
  expect(first.modelRuntime).toBe(second.modelRuntime);
  const firstFiles = {
    id: 'node:local',
    cwd: '/workspace/first/child',
    canonicalPath: vi.fn(),
  } as unknown as FileSystem;
  const secondFiles = { ...firstFiles, cwd: '/workspace/second' };
  const token = {};
  expect(first.bindProviderSession?.('child', firstFiles, token)).toBe(close);
  expect(second.bindProviderSession?.('main', secondFiles, {})).toBe(close);
  expect(second.bindProviderSession?.('realpath-is-remote', { ...secondFiles, id: 'remote:node' }, {})).toBeUndefined();
  expect(second.bindProviderSession?.('relative', { ...secondFiles, cwd: '.' }, {})).toBeUndefined();
  expect(bindProviderSession).toHaveBeenCalledTimes(2);
  expect(bindProviderSession.mock.calls).toMatchObject([
    ['child', { workspaceId: 'first', cwd: '/workspace/first/child', environment: { PATH: '/bin/first' } }],
    ['main', { workspaceId: 'second', cwd: '/workspace/second', environment: { PATH: '/bin/second' } }],
  ]);
  expect(bindProviderSession.mock.calls.map(([, admission]) => admission.environment)).toEqual([
    { PATH: '/bin/first' },
    { PATH: '/bin/second' },
  ]);
  expect(bindProviderSession.mock.calls[0]![1].files).toBe(firstFiles);
  expect(bindProviderSession.mock.calls[0]![1].requestToken).toBe(token);
  expect(bindProviderSession.mock.calls[0]![1].homeDirectory).toBe('/admitted-home');
  expect(
    (await createNodeModelDependencies(options('gateway'), { ...overrides, modelRuntime: runtime }))
      .bindProviderSession,
  ).toBeUndefined();

  // A session can open a delegated review lane after the host replaces its Pi service.
  let current: PoPiExtensionSupport | undefined = piExtensionSupport;
  const live = await createNodeModelDependencies(options('first'), {
    ...overrides,
    resolvePiExtensionSupport: () => current,
  });
  const releaseMain = live.bindProviderSession?.('main-before-reload', firstFiles, {});
  const releaseChild = vi.fn(async () => {});
  const replacement = vi.fn<NonNullable<PoPiExtensionSupport['bindProviderSession']>>(() => releaseChild);
  current = undefined;
  expect(() => live.bindProviderSession?.('during-reload', firstFiles, {})).toThrow('Pi extension support');
  current = { ...piExtensionSupport, bindProviderSession: replacement };
  expect(live.bindProviderSession?.('review', firstFiles, token)).toBe(releaseChild);
  expect(replacement.mock.calls[0]![1].requestToken).toBe(token);
  expect(replacement.mock.calls[0]![1].workspaceId).toBe('first');
  expect(bindProviderSession).toHaveBeenCalledTimes(3);
  await releaseMain?.();
  expect(close).toHaveBeenCalledOnce();
  expect(releaseChild).not.toHaveBeenCalled();
});
