import { PO_CONFIG_CONTRACT, type IPoConfigService, type PoConfigContext } from '@agimon-ai/po-config';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as autocompactServerPlugin } from '../generated/server';

const { shutdown, recordWarning } = vi.hoisted(() => ({
  shutdown: vi.fn(async () => {}),
  recordWarning: vi.fn(async () => {}),
}));
vi.mock('../src/services/autocompactTelemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/autocompactTelemetry')>()),
  borrowAutocompactTelemetry: vi.fn(() => ({ shutdown, recordWarning })),
}));

const snapshot = (modes: object) =>
  ({ settings: { modes }, harness: {}, requiresRelaunch: false }) as unknown as PoConfigContext;

/** A config service double whose snapshot a settings save replaces in place. */
function configService(initial: PoConfigContext) {
  let current = initial;
  const service = { getSnapshot: () => current } as unknown as IPoConfigService;
  return {
    service,
    replace(next: PoConfigContext) {
      current = next;
    },
  };
}

/** A session scope with the autocompact package mounted and the hook that reads the runtime configuration. */
async function mounted(live?: object) {
  const host = await PoServerScope.open('host');
  const scope = await PoServerScope.open('session', host);
  const registerHook = vi.fn((_hook: PoHeadlessHook) => ({ dispose: vi.fn() }));
  await host.serve({
    host: { scope: 'host', context: { scope: 'host', cwd: '/owned/session' } } as unknown as PoServerHostService,
    platform: createNodePlatform(),
  });
  await scope.bind(PoHeadlessHost, {
    assertActive: vi.fn(),
    context: { session: {}, environment: {}, cwd: '/owned/session', ...live },
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    registerHook,
    registerActivity: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService);
  if (live) await scope.bind(PO_CONFIG_CONTRACT, configService(snapshot({ autocompact: {} })).service);
  await scope.install([autocompactServerPlugin]);
  const manual = registerHook.mock.calls.map(([hook]) => hook).find((hook) => hook.event === 'session_before_compact')!;
  // Manual compaction reads the configuration first; an enabled one then fails on this bare session double.
  const notify = vi.fn();
  const execution = {
    repoRoot: '/owned/session',
    textCompletion: { summarize: vi.fn(), available: vi.fn(() => true) },
    client: { notify },
    session: {},
  } as unknown as PoHeadlessExecutionContext;
  const compactManually = () =>
    (manual.handle as (event: Record<string, unknown>, context: PoHeadlessExecutionContext) => unknown)(
      { reason: 'manual' },
      execution,
    );
  return { host, scope, compactManually, notify };
}

describe('autocompact on a host that admits its configuration', () => {
  it('restores an already started assistant on remount without another session_ready', async () => {
    const cancel = vi.fn();
    const scheduleIdle = vi.fn(() => cancel);
    const t = await mounted({
      sessionId: 'resting',
      isTrustedAssistantSession: async () => true,
      client: { setStatus: vi.fn(), notify: vi.fn() },
      session: {
        started: true,
        registerCheckpointBoundary: () => ({ dispose: vi.fn(), appendMessage: vi.fn() }),
        lifecycle: { scheduleIdle, onBeforeDispose: () => () => {} },
        activity: async () => ({ isIdle: true, hasPendingMessages: false }),
        contextUsage: async () => ({ tokens: 40_000, contextWindow: 500_000 }),
        entriesNewestFirst: async function* () {},
      },
    });
    try {
      await vi.waitFor(() => expect(scheduleIdle).toHaveBeenCalledTimes(1));
      await t.scope.uninstall([autocompactServerPlugin.name]);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      await t.host.dispose();
    }
  });

  it('reads the admitted snapshot, observes its replacement, and never the config files', async () => {
    const t = await mounted();
    try {
      const config = configService(snapshot({ autocompact: { enabled: false } }));
      await t.scope.bind(PO_CONFIG_CONTRACT, config.service);

      expect(await t.compactManually()).toBeUndefined();
      expect(t.notify).not.toHaveBeenCalled();

      config.replace(snapshot({ autocompact: { enabled: true } }));
      await expect(t.compactManually()).rejects.toThrow();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
    } finally {
      await t.scope.uninstall([autocompactServerPlugin.name]);
      await t.host.dispose();
    }
  });

  it('pauses on provider withdrawal and resumes on rebinding without remounting', async () => {
    const t = await mounted();
    try {
      const release = await t.scope.bind(
        PO_CONFIG_CONTRACT,
        configService(snapshot({ autocompact: { enabled: false } })).service,
      );
      await t.compactManually();
      expect(t.notify).not.toHaveBeenCalled();
      await release();
      await t.compactManually();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
      await t.scope.bind(PO_CONFIG_CONTRACT, configService(snapshot({ autocompact: { enabled: true } })).service);
      await expect(t.compactManually()).rejects.toThrow();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
    } finally {
      await t.scope.uninstall([autocompactServerPlugin.name]);
      await t.host.dispose();
    }
  });

  it('fails closed with an explicit notice while the host has admitted nothing', async () => {
    recordWarning.mockClear();
    const t = await mounted();
    try {
      expect(await t.compactManually()).toBeUndefined();
      expect(await t.compactManually()).toBeUndefined();

      const notices = t.notify.mock.calls.filter(([notice]) => String(notice.body).includes('configuration'));
      expect(notices).toHaveLength(1);
      expect(notices[0]![0]).toMatchObject({ level: 'warning' });
      expect(recordWarning).toHaveBeenCalledTimes(1);
    } finally {
      await t.scope.uninstall([autocompactServerPlugin.name]);
      await t.host.dispose();
    }
  });
});
