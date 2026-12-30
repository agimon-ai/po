import { expect, it, vi } from 'vitest';

import { DoDeadlines } from '../src/composition/doDeadlines';
import { SUBAGENT_KEY, SubagentHost } from '../src/composition/subagents';

vi.mock('cloudflare:workers', () => ({ RpcTarget: class {} }));
vi.mock('../src/composition/remoteChildSession', () => ({}));

it('rearms subagent expiry and protects a replacement during cleanup', async () => {
  const data = new Map<string, unknown>([[SUBAGENT_KEY, { expiresAt: 20 }]]);
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => data.set(key, value),
    delete: async (key: string) => data.delete(key),
    deleteAll: async () => data.clear(),
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    transaction(run: (tx: unknown) => Promise<unknown>) {
      return run(this);
    },
  } as unknown as DurableObjectStorage;
  const deadlines = new DoDeadlines(storage);
  await deadlines.reconcile({ computer: 10, 'subagent-expiry': 20 });
  const close = vi.fn().mockImplementationOnce(() => deadlines.set('subagent-expiry', 30));
  const host = new SubagentHost(storage, { close } as never);
  expect(await host.expire(15)).toBe(true);
  expect(alarm).toBe(10);
  await host.expire(20);
  expect(await host.owns()).toBe(true);
  expect((await deadlines.get('subagent-expiry'))?.at).toBe(30);
  await host.expire(21);
  expect(close).toHaveBeenCalledTimes(1);
  await host.expire(30);
  expect(await host.owns()).toBe(false);
});
