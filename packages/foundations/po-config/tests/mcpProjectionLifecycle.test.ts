import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_MCP_PROJECTION_CONTRACT, type PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import { PO_NOTIFICATION_CONTRACT, type PoNotificationService } from '@agimon-ai/po-core/notification';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PO_FS_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PO_READINESS_CONTRACT } from '../src/exports/readiness';

const mocks = vi.hoisted(() => ({
  harness: {
    root: '/repo',
    temporaryDirectory: '/run/current',
    preset: 'copilot',
    domains: ['development'],
    mcp: true,
    mcpProjection: {
      version: 1,
      enabled: true,
      fingerprint: 'projection-1',
      repoRoot: '/repo',
      stagingDirectory: '/run/pinned',
      sources: [],
    } as PoMcpProjection | undefined,
  },
  createConfigContext: vi.fn(),
  notify: vi.fn(),
  createTelemetry: vi.fn(() => {
    throw new Error('Config must borrow telemetry from its host');
  }),
}));
vi.mock('../src/services/sessionConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/sessionConfig')>()),
  createNativePoConfigContext: mocks.createConfigContext,
}));
vi.mock('@agimon-ai/po-core/telemetry', () => ({
  createPoTelemetry: mocks.createTelemetry,
}));

import { serverPlugin } from '../generated/server';
import { PO_CONFIG_CONTRACT } from '../src/schemas/configContract';
import { createConfigRuntime } from '../src/services/configRuntime';
import { createPoReadinessCoordinator } from '../src/services/readiness';

vi.mock('../src/services/readiness', { spy: true });

const CONFIG_PACKAGE_ID = '@agimon-ai/po-config';

function configValue() {
  return {
    settings: { projectTrust: 'ask' as const },
    harness: structuredClone(mocks.harness),
    requiresRelaunch: false,
  };
}

async function nativeHost(sessionId = 'session-1') {
  const host = await PoServerScope.open('host');
  // Config reads are mocked; the server plugin only needs a FileSystem to hand them.
  await host.bind(PO_FS_CONTRACT, {} as FileSystem);
  const root = await PoServerScope.open('session', host);
  const execution = {
    cwd: '/repo/worktree',
    sessionId,
    environment: {},
    client: { notify: mocks.notify },
    session: { entries: vi.fn(), appendCustomEntry: vi.fn() },
  };
  await root.bind(PoHeadlessHost, {
    context: execution,
    registerResource: () => ({ dispose() {} }),
    registerActivity: (activity: { start: () => unknown }) => {
      const stop = activity.start();
      return { dispose: () => (typeof stop === 'function' ? stop() : undefined) };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService);
  const start = root.install([serverPlugin]);
  return { root, execution, start, close: () => host.dispose() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.harness.mcp = true;
  mocks.harness.mcpProjection = {
    version: 1,
    enabled: true,
    fingerprint: 'projection-1',
    repoRoot: '/repo',
    stagingDirectory: '/run/pinned',
    sources: [],
  };
  mocks.createConfigContext.mockImplementation(async () => configValue());
});

describe('native Config MCP ownership', () => {
  it('withdraws the config binding if projection publication fails', async () => {
    const release = vi.fn(async () => undefined);
    const runtime = await Effect.runPromise(
      createConfigRuntime(
        {
          resolve: () => undefined,
          async provide(contract) {
            if (contract.name === PO_MCP_PROJECTION_CONTRACT.name) throw new Error('projection failed');
            return release;
          },
        },
        {
          sessionId: 'partial',
          cwd: '/repo',
          client: { notify: mocks.notify },
        } as unknown as PoHeadlessHostService['context'],
        {} as FileSystem,
      ).pipe(Effect.provide(Path.layer)),
    );
    expect(await Effect.runPromise(runtime.ready)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledOnce();
    await runtime.dispose();
  });

  it('waits for config I/O before native startup completes and initializes only once', async () => {
    let finish: (() => void) | undefined;
    mocks.createConfigContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(configValue());
        }),
    );
    const native = await nativeHost();
    await vi.waitFor(() => expect(finish).toBeDefined());
    // A mounting generation's pending coordinator is private until commit.
    expect(native.root.resolve(PO_READINESS_CONTRACT)).toBeUndefined();
    const readiness = vi.mocked(createPoReadinessCoordinator).mock.results.at(-1)?.value;
    expect(readiness?.read(CONFIG_PACKAGE_ID)).toMatchObject({ state: 'pending' });
    expect(native.root.resolve(PO_MCP_PROJECTION_CONTRACT)).toBeUndefined();
    let started = false;
    const startup = native.start.then(() => {
      started = true;
    });
    await Promise.resolve();
    expect(started).toBe(false);
    finish?.();
    await startup;
    expect(native.root.resolve(PO_READINESS_CONTRACT)).toBe(readiness);
    expect(mocks.createConfigContext).toHaveBeenCalledOnce();
    expect(native.root.resolve(PO_CONFIG_CONTRACT)?.getSnapshot()).toMatchObject({ harness: { root: '/repo' } });
    expect(readiness?.read(CONFIG_PACKAGE_ID)).toMatchObject({ state: 'ready' });
    expect(Object.isFrozen(native.root.resolve(PO_MCP_PROJECTION_CONTRACT)?.getSnapshot())).toBe(true);
    await native.close();
    expect(native.root.resolve(PO_MCP_PROJECTION_CONTRACT)).toBeUndefined();
    expect(mocks.createTelemetry).not.toHaveBeenCalled();
    expect(() => readiness?.start('late', 'late', async () => ({ value: undefined }))).toThrow('disposed');
  });

  it.each(['disabled', 'missing', 'foreign-root'])(
    'publishes explicit disabled MCP for %s projection',
    async (reason) => {
      if (reason === 'disabled') mocks.harness.mcp = false;
      if (reason === 'missing') mocks.harness.mcpProjection = undefined;
      if (reason === 'foreign-root' && mocks.harness.mcpProjection)
        mocks.harness.mcpProjection = { ...mocks.harness.mcpProjection, repoRoot: '/other' };
      const native = await nativeHost();
      await native.start;
      expect(native.root.resolve(PO_MCP_PROJECTION_CONTRACT)?.getSnapshot()).toMatchObject({
        enabled: false,
        repoRoot: '/repo',
        stagingDirectory: '/run/current',
      });
      await native.close();
    },
  );

  it('keeps failed readiness observable and completes startup without partial services', async () => {
    mocks.createConfigContext.mockRejectedValueOnce(new Error('config read failed'));
    const native = await nativeHost();
    await native.start;
    expect(native.root.resolve(PO_READINESS_CONTRACT)?.read(CONFIG_PACKAGE_ID)).toMatchObject({ state: 'failed' });
    expect(native.root.resolve(PO_MCP_PROJECTION_CONTRACT)).toBeUndefined();
    expect(native.root.resolve(PO_CONFIG_CONTRACT)).toBeUndefined();
    expect(mocks.notify).toHaveBeenCalledWith({
      body: expect.stringContaining('config read failed'),
      level: 'warning',
    });
    await native.close();
  });

  it('routes failure through the notification service', async () => {
    mocks.createConfigContext.mockImplementationOnce(async () => {
      await Promise.resolve();
      throw new Error('config read failed');
    });
    const native = await nativeHost();
    const request = vi.fn();
    await native.root.bind(PO_NOTIFICATION_CONTRACT, {
      generation: 'notification-test',
      request,
    } satisfies PoNotificationService);
    await native.start;
    expect(request).toHaveBeenCalledOnce();
    expect(mocks.notify).not.toHaveBeenCalled();
    await native.close();
  });

  it('isolates native generations and waits for pending initialization before disposing all services', async () => {
    let finish: (() => void) | undefined;
    mocks.createConfigContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(configValue());
        }),
    );
    const first = await nativeHost('first');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const second = await nativeHost('second');
    await second.start;
    expect(first.root.resolve(PO_READINESS_CONTRACT)).toBeUndefined();
    const readiness = vi.mocked(createPoReadinessCoordinator).mock.results.at(-2)?.value;
    let closed = false;
    const close = first.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(readiness?.read(CONFIG_PACKAGE_ID)).toMatchObject({ state: 'pending' });
    finish?.();
    await close;
    await Promise.allSettled([first.start]);
    expect(first.root.resolve(PO_MCP_PROJECTION_CONTRACT)).toBeUndefined();
    expect(second.root.resolve(PO_MCP_PROJECTION_CONTRACT)?.sessionId).toBe('second');
    expect(first.root.resolve(PO_CONFIG_CONTRACT)).toBeUndefined();
    expect(first.root.resolve(PO_READINESS_CONTRACT)).toBeUndefined();
    expect(() => readiness?.start('late', 'late', async () => ({ value: undefined }))).toThrow('disposed');
    await second.close();
    expect(mocks.createTelemetry).not.toHaveBeenCalled();
  });
});
