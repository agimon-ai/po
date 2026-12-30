import { createPoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import { createPoServerHost } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createIosSettingsMethod } from '../../../src/extensions/(backend)/_lib/settingsMethod.server';
import type { IosPool } from '../../../src/services/devicePool/type';
import type { IosSettingsRuntime } from '../../../src/types/iosSettings';
import { createFakeSimctl } from '../../fixtures/fakeSimctl';

describe('global iOS settings method', () => {
  it('validates inputs, reports discovered identifiers and resolves the current elected activation', async () => {
    const simctl = createFakeSimctl();
    const devices = vi.fn(async () => [
      {
        udid: '00008110-001A000000000001',
        name: 'Real phone',
        paired: true,
        connected: false,
        leased: true,
        availability: 'excluded',
      },
    ]);
    let pool: IosPool | undefined = { simctl, devices } as unknown as IosPool;
    let runtime: IosSettingsRuntime | undefined = {
      configFile: '/isolated-po/config.yaml',
      applied: {
        pool: { minBooted: 0, maxBooted: 2, maxDevices: 4, idleShutdownMinutes: 10, waitTimeoutSeconds: 120 },
        availability: {},
        developmentTeam: 'ABCDE12345',
      },
    };
    const registry = createPoPluginRegistry();
    const host = createPoServerHost({
      scope: 'host',
      pluginRegistry: registry,
      context: {
        scope: 'host',
        cwd: '/home',
        homeDirectory: '/home',
        environment: { PO_HOME: '/isolated-po' },
        onNotice: () => undefined,
      },
    });
    const method = createIosSettingsMethod(
      host,
      { resolveIosServices: () => ({ pool, runtime }) },
      { runExit: Effect.runPromiseExit },
      createNodePlatform().path!,
    );
    method.register(host);
    const call = { mount: { scope: 'host' }, service: 'ios', method: 'settings', input: {} };
    await expect(registry.invoke({ ...call, input: { restart: true } }, 'client-to-server')).rejects.toThrow(
      'Invalid input',
    );
    const result = await registry.invoke(call, 'client-to-server');
    expect(result).toMatchObject({
      active: true,
      configFile: '/isolated-po/config.yaml',
      applied: runtime.applied,
      phones: [{ name: 'Real phone', connected: false, leased: true, availability: 'excluded' }],
      runtimes: [
        {
          identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
          models: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' }, {}],
        },
      ],
    });
    expect(simctl.calls).toEqual(['listRuntimes']);
    pool = undefined;
    runtime = undefined;
    await expect(registry.invoke(call, 'client-to-server')).resolves.toMatchObject({
      active: false,
      configFile: '/isolated-po/config.yaml',
      phones: [],
      runtimes: [],
    });
    expect(devices).toHaveBeenCalledTimes(1);
    await expect(
      registry.invoke({ ...call, mount: { scope: 'session', sessionId: 'other' } }, 'client-to-server'),
    ).rejects.toThrow('not mounted');
    host.dispose();
    registry.dispose();
  });
});
