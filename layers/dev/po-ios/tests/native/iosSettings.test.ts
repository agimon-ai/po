import type { WebPluginRuntime } from '@agimon-ai/po-core/native';
import { expect, it, vi } from 'vitest';

import {
  settingsRuntime,
  startSettingsRuntime,
} from '../../src/extensions/(frontend)/setting/_lib/settingsRuntime.native';

it('binds native Settings to the host scoped method transport and removes it on disposal', async () => {
  const invokeServerMethod = vi.fn(async (_call: unknown) => ({ active: false }));
  const stop = startSettingsRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
  const call = { mount: { scope: 'host' as const }, service: 'ios', method: 'settings', input: {} };
  await expect(settingsRuntime.store.state?.(call)).resolves.toEqual({ active: false });
  expect(invokeServerMethod).toHaveBeenCalledWith(call);
  stop();
  expect(settingsRuntime.store.state).toBeUndefined();
});
