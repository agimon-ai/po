import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import {
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoFileWatchService,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import type { DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Deferred, Effect, Fiber, Path } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import { SkillDiscoveryError } from '../../../src/dataTypes/skillDiscoveryErrors';
import { discoverServerSkills } from '../../../src/services/serverInventory';
import { createSkillInventory } from '../../../src/services/skillInventory';

vi.mock('../../../src/services/serverInventory', () => ({ discoverServerSkills: vi.fn() }));
const discover = vi.mocked(discoverServerSkills);
const inventory = (catalog: string) => ({
  catalog,
  inventory: { skills: [], diagnostics: [] },
  groups: [],
  mcpGroups: [],
  relations: {},
});
const context = {
  repoRoot: '/repo',
  cwd: '/repo',
  environment: { HOME: '/home' },
} as unknown as PoHeadlessExecutionContext;
const discovery = (name = 'writing'): DomainDiscovery => ({
  manifest: {
    plugins: { roots: [], marketplaces: [], entries: {}, diagnostics: [] },
    domains: { work: { baseDirectory: '/repo' } },
    aliases: {},
  },
  domains: { work: { plugins: [{ name, directory: '/repo/plugins/' + name }] } },
});

async function fixture() {
  const scope = await PoServerScope.open('workspace');
  const fs = createNodePlatform().env('/repo');
  const stop = vi.fn(async () => {});
  const watch = vi.fn<PoFileWatchService['watch']>().mockImplementation(async () => ({
    ok: true,
    value: { mode: 'native', stop, release: stop, [Symbol.asyncDispose]: stop },
  }));
  const service = createSkillInventory.pipe(
    Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope.service()),
    Effect.provideService(PO_FS_CONTRACT, fs),
    Effect.provideService(PO_FILE_WATCH_CONTRACT, { watch, releaseAll: vi.fn() }),
    Effect.provide(Path.layer),
  );
  return { service, watch, stop, scope };
}

afterEach(() => {
  discover.mockReset();
  vi.restoreAllMocks();
});

it('shares matching domains across sessions, but isolates workspaces, checkouts and changes to resolved sources', async () => {
  const { service, watch, stop, scope } = await fixture();
  discover.mockReturnValue(Effect.succeed(inventory('ok')));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* service;
        const b = yield* service;
        const wake = () => a.read(context, discovery(), false);
        yield* Effect.all([wake(), wake(), wake()], { concurrency: 'unbounded' });
        yield* a.read({ ...context, sessionId: 'another' }, discovery(), false);
        expect(discover).toHaveBeenCalledTimes(1);
        expect(watch.mock.calls[0]?.[0]).toContainEqual({ path: '/repo/plugins/writing/skills', recursive: true });
        yield* b.read(context, discovery(), false);
        yield* a.read({ ...context, cwd: '/repo/other' }, discovery(), false);
        yield* a.read(context, discovery('testing'), false);
        expect(discover).toHaveBeenCalledTimes(4);
        watch.mock.calls[0]![1]({ kind: 'overflow' });
        yield* wake();
        yield* wake();
        expect(discover).toHaveBeenCalledTimes(5);
        yield* a.read(context, discovery(), true);
        yield* wake();
        expect(discover).toHaveBeenCalledTimes(6);
      }),
    ),
  );
  expect(stop).toHaveBeenCalledTimes(6);
  await scope.dispose();
});

it('does not bind the shared worker to the first waiter and retries a failed scan', async () => {
  const { service, scope } = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* service;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        discover
          .mockReturnValueOnce(Effect.fail(new SkillDiscoveryError({ message: 'unavailable', cause: 'unavailable' })))
          .mockReturnValueOnce(
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return inventory('ready');
            }),
          );
        const wake = () => a.read(context, discovery(), false);
        expect((yield* Effect.result(wake()))._tag).toBe('Failure');
        const first = yield* Effect.forkScoped(wake());
        yield* Deferred.await(started);
        const joined = vi.fn();
        const sibling = yield* Effect.forkScoped(a.read(context, discovery(), false, joined), {
          startImmediately: true,
        });
        expect(joined).toHaveBeenCalledOnce();
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(gate, undefined);
        expect((yield* Fiber.join(sibling)).catalog).toBe('ready');
        expect((yield* a.read(context, discovery(), false, joined)).catalog).toBe('ready');
        expect(joined).toHaveBeenCalledOnce();
        expect(discover).toHaveBeenCalledTimes(2);
      }),
    ),
  );
  await scope.dispose();
});

it('partitions policy and configuration, strips session capabilities and detaches cached metadata', async () => {
  const { service, scope } = await fixture();
  discover.mockReturnValue(Effect.succeed(inventory('shared')));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* service;
        const first = yield* a.read(
          { ...context, currentChildRun: () => undefined, environment: { ...context.environment, TOKEN: 'private' } },
          discovery(),
          false,
        );
        expect(discover.mock.calls[0]![0]).not.toHaveProperty('currentChildRun');
        expect(discover.mock.calls[0]![0].environment).not.toHaveProperty('TOKEN');
        Object.assign(first.inventory, { diagnostics: ['private'] });
        expect((yield* a.read(context, discovery(), false)).inventory.diagnostics).toEqual([]);
        expect(discover).toHaveBeenCalledTimes(1);
        const restricted = { ...context, restrictedTools: [] };
        yield* a.read(restricted, discovery(), false);
        yield* a.read({ ...context, forkReadonly: true }, discovery(), false);
        yield* a.read(
          { ...context, environment: { ...context.environment, PO_COMPOSITION_FINGERPRINT: 'next' } },
          discovery(),
          false,
        );
        yield* a.read(context, discovery(), true);
        yield* a.read(restricted, discovery(), false);
        expect(discover).toHaveBeenCalledTimes(5);
      }),
    ),
  );
  await scope.dispose();
});

it('retires the watch and retries when the last waiter cancels', async () => {
  const { service, scope, stop } = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* service;
        const started = yield* Deferred.make<void>();
        discover
          .mockReturnValueOnce(Effect.andThen(Deferred.succeed(started, undefined), Effect.never))
          .mockReturnValueOnce(Effect.succeed(inventory('retry')));
        const first = yield* Effect.forkScoped(a.read(context, discovery(), false));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        expect(stop).toHaveBeenCalledTimes(1);
        expect((yield* a.read(context, discovery(), false)).catalog).toBe('retry');
      }),
    ),
  );
  expect(stop).toHaveBeenCalledTimes(2);
  await scope.dispose();
});
