import { Effect, Path } from 'effect';

import { readPoSessionEnvironment } from '../../src/pi/extensionRunnerHost';
import { readContextDetail, removeContextDetail, writeContextDetail } from '../../src/services/contextDetailStore';
import { NATIVE_TOOL_FACTORIES } from '../../src/services/nativeChildTools';
import { createNodeModelDependencies } from '../../src/services/nodeModelDependencies';
import { piAgentDirectory, poHomeDirectory } from '../../src/services/piSettings';
import { makeAsyncContext } from '../../src/systems/main/adapters/asyncContext.edge';
import { createHeadlessSessionHost } from '../../src/systems/main/adapters/headlessSessionHost';
import { createSelectionCommand } from '../../src/systems/main/adapters/selectionCommand';

describe('session host seams on the edge', () => {
  it('isolates overlapping command scopes and restores the outer scope', async () => {
    const context = createSelectionCommand({ create: makeAsyncContext });
    const results = await Promise.all(
      [true, false].map((selection) =>
        context.run(selection, async () => {
          await Promise.resolve();
          return context.current();
        }),
      ),
    );
    expect(results).toEqual([true, false]);
    expect(context.current()).toBeUndefined();
  });

  it('evicts edge context detail on failed host startup', async () => {
    const sessionId = 'edge-failed-start';
    const environment = {};
    writeContextDetail(undefined, sessionId, 1, [], environment);
    expect(readContextDetail(undefined, sessionId, environment)).toBeDefined();
    await expect(
      createHeadlessSessionHost({
        platform: {},
        sessionId,
        environment,
        modelDependencies: async () => {
          throw new Error('startup unavailable');
        },
      } as never),
    ).rejects.toThrow('startup unavailable');
    expect(readContextDetail(undefined, sessionId, environment)).toBeUndefined();
  });

  it('isolates co-located DO scopes and distinguishes raw session ids (a/b vs a_b)', () => {
    const scopeA = {};
    const scopeB = {};
    writeContextDetail(undefined, 'a/b', 1, [], scopeA);
    writeContextDetail(undefined, 'a_b', 2, [], scopeA);
    writeContextDetail(undefined, 'a/b', 3, [], scopeB);

    expect(readContextDetail(undefined, 'a/b', scopeA)?.revision).toBe(1);
    expect(readContextDetail(undefined, 'a_b', scopeA)?.revision).toBe(2);
    expect(readContextDetail(undefined, 'a/b', scopeB)?.revision).toBe(3);

    removeContextDetail(undefined, 'a/b', scopeA);
    expect(readContextDetail(undefined, 'a/b', scopeA)).toBeUndefined();
    expect(readContextDetail(undefined, 'a_b', scopeA)?.revision).toBe(2);
    expect(readContextDetail(undefined, 'a/b', scopeB)?.revision).toBe(3);

    removeContextDetail(undefined, 'a_b', scopeA);
    removeContextDetail(undefined, 'a/b', scopeB);
  });

  it('refuses Node-only model dependencies, CLI packs and native child tools', async () => {
    await expect(createNodeModelDependencies({} as never)).rejects.toThrow('pass modelDependencies');
    expect(Object.keys(NATIVE_TOOL_FACTORIES)).toEqual([]);
  });
});

describe('host environment on the edge', () => {
  it('never falls back to process.env, which holds the Worker deployment vars', () => {
    const previous = { home: process.env.PO_HOME, composed: process.env.PO_COMPOSED };
    process.env.PO_HOME = '/leaked';
    process.env.PO_COMPOSED = '1';
    try {
      const environment = readPoSessionEnvironment(undefined);
      expect(readPoSessionEnvironment(undefined)).toEqual({});
      expect(readPoSessionEnvironment('unregistered-session')).toEqual({});
      const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
      expect(poHomeDirectory('/home/po', environment, path)).toBe('/home/po/.po');
      expect(piAgentDirectory(environment, '/home/po', path)).toBe('/home/po/.po/agent');
    } finally {
      if (previous.home === undefined) delete process.env.PO_HOME;
      else process.env.PO_HOME = previous.home;
      if (previous.composed === undefined) delete process.env.PO_COMPOSED;
      else process.env.PO_COMPOSED = previous.composed;
    }
  });
});
