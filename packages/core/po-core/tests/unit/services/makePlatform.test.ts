import {
  ExecutionEnvFactory,
  HostRuntime,
  Protocol,
  Sqlite,
  type PoExtendedProcessSpawner,
} from '@agimon-ai/po-contract';
import { SessionStorage } from '@agimon-ai/po-persist';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';

import { makePlatform } from '../../../src/services/makePlatform';

const sqlite = { abiVersion: 1 as const, open: async () => ({}) as never };
const sessions = {} as never;
const protocol = {} as never;
const created: unknown[] = [];

const base = (
  runtime: Partial<{
    homeDirectory: string;
    temporaryDirectory: string;
    spawnExtendedProcess: PoExtendedProcessSpawner;
  }>,
) =>
  Layer.mergeAll(
    Layer.succeed(HostRuntime)({ kind: 'test', ...runtime }),
    Layer.succeed(Sqlite)(sqlite),
    Layer.succeed(SessionStorage)(sessions),
    Layer.succeed(ExecutionEnvFactory)({
      create: (options) => {
        created.push(options);
        return { cwd: options?.cwd } as never;
      },
    }),
  );

describe('makePlatform', () => {
  it('maps host services onto the platform and builds cwd-scoped environments', async () => {
    const platform = await Effect.runPromise(
      Effect.provide(
        makePlatform,
        Layer.mergeAll(
          base({ homeDirectory: '/home/a', temporaryDirectory: '/tmp/a' }),
          Layer.succeed(Protocol)(protocol),
        ),
      ),
    );
    expect(platform).toMatchObject({
      abiVersion: 1,
      homeDirectory: '/home/a',
      temporaryDirectory: '/tmp/a',
      sqlite,
      sessions,
      protocol,
    });
    expect(platform.env('/work')).toEqual({ cwd: '/work' });
    expect(created.at(-1)).toEqual({ cwd: '/work' });
  });

  it('omits protocol and temporaryDirectory when the host binds neither', async () => {
    const platform = await Effect.runPromise(Effect.provide(makePlatform, base({ homeDirectory: '/home/a' })));
    expect('protocol' in platform).toBe(false);
    expect('ipcWorkers' in platform).toBe(false);
    expect('temporaryDirectory' in platform).toBe(false);
    expect('spawnExtendedProcess' in platform).toBe(false);
  });

  it('forwards optional spawnExtendedProcess on platform and hostRuntime when bound', async () => {
    const spawnExtendedProcess = () => ({}) as never;
    const platform = await Effect.runPromise(
      Effect.provide(makePlatform, base({ homeDirectory: '/home/a', spawnExtendedProcess })),
    );
    expect(platform.spawnExtendedProcess).toBe(spawnExtendedProcess);
    expect(platform.hostRuntime?.spawnExtendedProcess).toBe(spawnExtendedProcess);
  });

  it('dies when the host runtime has no home directory', async () => {
    await expect(Effect.runPromise(Effect.provide(makePlatform, base({})))).rejects.toThrow(/no home directory/);
  });
});
