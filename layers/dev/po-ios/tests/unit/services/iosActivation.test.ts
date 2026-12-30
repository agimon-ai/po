import type { PoHostContributionActivation } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import { activatePool } from '../../../src/extensions/(backend)/_lib/globalRoot';
import { IOS_POOL_CONTRACT } from '../../../src/schemas/contracts';
import * as pools from '../../../src/services/devicePool';
import * as runners from '../../../src/services/deviceRunner';
import * as stores from '../../../src/services/poolStore';
import * as helpers from '../../../src/services/simHelper';
import * as native from '../../../src/services/simulatorHost/index.edge';

afterEach(() => vi.restoreAllMocks());

function fixture(failure?: string, abortAt?: string) {
  const events: string[] = [];
  const controller = new AbortController();
  const step = (name: string) => {
    events.push(name);
    if (name === failure) throw new Error(name);
    if (name === abortAt) controller.abort(new Error('aborted'));
  };
  const pool = { start: async () => step('start'), dispose: async () => step('dispose') };
  vi.spyOn(stores, 'createPoolStore').mockReturnValue({} as ReturnType<typeof stores.createPoolStore>);
  vi.spyOn(pools, 'createDevicePool').mockReturnValue(pool as ReturnType<typeof pools.createDevicePool>);
  const runner = vi.spyOn(runners, 'createDeviceRunner');
  const helper = vi.spyOn(helpers, 'createSimHelper');
  const context = { homeDirectory: '/home', environment: { PO_HOME: '/custom' }, onNotice: vi.fn() };
  const read = vi.fn().mockRejectedValue(new Error('invalid YAML'));
  const activation = {
    scope: { resolve: () => ({ path: '/custom/config.yaml', read }) },
    host: { context },
    signal: controller.signal,
    async provide(contract: unknown) {
      const name = contract === IOS_POOL_CONTRACT ? 'pool' : 'settings';
      step(name);
      return async () => step(`withdraw ${name}`);
    },
  } as unknown as PoHostContributionActivation;
  const exec = vi.fn();
  const readTextFile = vi.fn().mockRejectedValue(new Error('forbidden'));
  const services = {
    invocation: { runExit: Effect.runPromiseExit },
    connection: {},
    fs: {
      createDir: async () => {
        step('directory');
        return { ok: true };
      },
      readTextFile,
    },
    path: createNodePlatform().path!,
    shell: { exec },
    native,
    packageResource: { path: () => undefined },
  } as unknown as Parameters<typeof activatePool>[1];
  return {
    activate: () => activatePool(activation, services),
    events,
    controller,
    activation,
    runner,
    helper,
    exec,
    readTextFile,
    read,
    notice: context.onNotice,
  };
}

it.each([
  ['directory', ['directory']],
  ['start', ['directory', 'start', 'dispose']],
  ['pool', ['directory', 'start', 'pool', 'dispose']],
  ['settings', ['directory', 'start', 'pool', 'settings', 'withdraw pool', 'dispose']],
] as const)('unwinds only acquired resources on failure at %s', async (failure, expected) => {
  const f = fixture(failure);
  await expect(f.activate()).rejects.toThrow(failure);
  expect(f.events).toEqual(expected);
});

it.each([
  ['before', []],
  ['start', ['directory', 'start', 'dispose']],
  ['pool', ['directory', 'start', 'pool', 'withdraw pool', 'dispose']],
  ['settings', ['directory', 'start', 'pool', 'settings', 'withdraw settings', 'withdraw pool', 'dispose']],
] as const)('stops publication and unwinds on abort at %s', async (abortAt, expected) => {
  const f = fixture(undefined, abortAt);
  if (abortAt === 'before') f.controller.abort(new Error('aborted'));
  await expect(f.activate()).rejects.toThrow('aborted');
  expect(f.events).toEqual(expected);
});

it('retains startup and cleanup failures without skipping pool disposal', async () => {
  const f = fixture('withdraw pool', 'pool');
  await expect(f.activate()).rejects.toMatchObject({ errors: [new Error('aborted'), expect.any(AggregateError)] });
  expect(f.events.at(-1)).toBe('dispose');
});

it('shares teardown after retirement even when settings withdrawal fails', async () => {
  const f = fixture('withdraw settings');
  const dispose = await f.activate();
  if (!dispose) throw new Error('Expected active pool');
  Object.defineProperty(f.activation, 'host', {
    get: () => {
      throw new Error('retired');
    },
  });
  f.controller.abort();
  const first = dispose();
  expect(dispose()).toBe(first);
  await expect(first).rejects.toThrow('iOS pool teardown failed.');
  expect(f.events.slice(4)).toEqual(['withdraw settings', 'withdraw pool', 'dispose']);
});

it('uses custom PO_HOME, tolerates invalid YAML and retries the shared developer directory lookup', async () => {
  const f = fixture();
  const dispose = await f.activate();
  expect(f.readTextFile).not.toHaveBeenCalled();
  expect(f.notice).toHaveBeenCalledWith('iOS pool: ignoring ios settings in /custom/config.yaml: invalid YAML');
  const helper = f.helper.mock.calls[0][0];
  const runner = f.runner.mock.calls[0][0];
  f.exec.mockRejectedValueOnce(new Error('transient')).mockImplementationOnce(async (_, { onOutput }) => {
    onOutput('/Xcode\n', {}, { stream: 'stdout' });
    return { ok: true, value: { exitCode: 0 } };
  });
  await expect(helper.developerDir()).rejects.toThrow('transient');
  await expect(Promise.all([runner.developerDir(), helper.developerDir()])).resolves.toEqual(['/Xcode', '/Xcode']);
  expect(f.exec).toHaveBeenCalledTimes(2);
  await dispose?.();
});

it('reports an unsupported edge host without starting native work', async () => {
  const probe = native.createProcessProbe(undefined, vi.fn());
  expect(probe).toMatchObject({ platform: 'edge', pid: 0 });
  expect(probe.isAlive(1)).toBe(false);
  expect(await probe.startedAt(1)).toBeUndefined();
  expect(() => native.spawnLineProcess('test', {})).toThrow('edge runtime');
  expect(() => native.spawnRecorder([], {})).toThrow('edge runtime');
  const connectTcp = native.createSocketConnector({ runExit: Effect.runPromiseExit }, undefined);
  await expect(connectTcp({ host: 'localhost', port: 0 })).rejects.toThrow('edge runtime');
});

it('uses only the injected host settings once per activation', async () => {
  const f = fixture();
  f.read.mockResolvedValue({ settings: { ios: { device: { developmentTeam: 'ABCDE12345' } } } });
  const dispose = await f.activate();
  expect(f.runner.mock.calls[0][0].developmentTeam).toBe('ABCDE12345');
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.readTextFile).not.toHaveBeenCalled();
  await dispose?.();
});
