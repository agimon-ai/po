import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import type { PoHeadlessSelection, PoHeadlessTool } from '../../../../../src/exports/headless';
import type { PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';

const owner: PoServerBundleEntry = {
  packageName: '@test/tools',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'test', layer: 'default' }],
};

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function setup(apply?: (tools: readonly PoHeadlessTool[]) => Promise<void>) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const resolveSelection = vi.fn((selection: PoHeadlessSelection) => selection);
  const validateSelection = vi.fn();
  const onApplied = vi.fn();
  const onSelectionStep = vi.fn();
  const onError = vi.fn();
  let tools: readonly PoHeadlessTool[] = [];
  const host = new HeadlessHost(root, {
    candidates: [owner],
    selection: { preset: 'test', activeLayers: [], domains: [] },
    context: (selection) => ({ selection }) as never,
    resolveSelection,
    validateSelection,
    onApplied,
    onSelectionStep,
    onError,
    applyTools: (next) => {
      tools = next;
      return apply?.(next);
    },
    applyResources: () => undefined,
  });
  host.setAvailableSources([owner.packageName]);
  const service = host.forOwner(owner, () => undefined);
  const add = (name: string) =>
    service.registerTool({
      name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [] }),
    });
  return {
    host,
    service,
    add,
    resolveSelection,
    validateSelection,
    onApplied,
    onSelectionStep,
    onError,
    names: () => tools.map((tool) => tool.name),
    close: async () => {
      await host.close();
      await root.dispose();
    },
  };
}

describe('headless contribution reconciliation', () => {
  it('batches ten tools and a restriction from the initial listener without resolving again', async () => {
    const f = await setup();
    try {
      const initial = vi.fn((selection: PoHeadlessSelection) => selection);
      f.host.registerInitialSelectionResolver(initial);
      const names = Array.from({ length: 10 }, (_, i) => 'tool_' + i);
      let passes = 0;
      f.host.subscribeSelection(() => {
        if (++passes !== 1) return;
        names.forEach(f.add);
        f.service.registerToolRestriction({ excludedTools: [names[0]!] });
        expect(f.host.status.ready).toBe(false);
        expect(f.host.status.requestedRevision).toBe(2);
      });
      await f.host.select({});
      expect(passes).toBe(2);
      expect(initial).toHaveBeenCalledTimes(1);
      expect(f.resolveSelection).toHaveBeenCalledTimes(1);
      expect(f.validateSelection).toHaveBeenCalledTimes(1);
      expect(f.onApplied).toHaveBeenCalledTimes(2);
      expect(f.names()).toEqual(names.slice(1));
      expect(f.host.status.ready).toBe(true);
      expect(f.onSelectionStep).toHaveBeenCalledWith(
        'layers',
        expect.any(Number),
        undefined,
        expect.objectContaining({
          cause_kind: 'contributions',
          merged_mutation_count: 11,
          dirty_categories_kind: 'tools,restrictions',
        }),
      );
    } finally {
      await f.close();
    }
  });

  it('settles Wake when selection listeners replace their restrictions on every notification', async () => {
    const f = await setup();
    try {
      let passes = 0;
      let restrictions: { dispose(): void }[] = [];
      f.service.subscribeSelection(() => {
        if (++passes > 3) throw new Error('Restriction feedback loop');
        for (const restriction of restrictions) restriction.dispose();
        restrictions = Array.from({ length: 7 }, (_, i) =>
          f.service.registerToolRestriction({ excludedTools: ['hidden_' + i] }),
        );
      });
      await f.host.select({});
      await f.host.settled();
      expect(passes).toBe(1);
      expect(f.host.status.ready).toBe(true);
      await f.host.select({}, { refresh: ['preset'] });
      await f.host.settled();
      expect(passes).toBe(2);
      expect(f.host.status.requestedRevision).toBe(4);
      expect(f.host.status.ready).toBe(true);
    } finally {
      await f.close();
    }
  });
  it('settles a mid-pass add/dispose burst and preserves explicit same-value refreshes', async () => {
    const f = await setup();
    try {
      await f.host.select({});
      let passes = 0;
      const first = f.add('first');
      f.host.subscribeSelection(() => {
        if (++passes !== 1) return;
        first.dispose();
        f.add('second');
      });
      const settled = f.host.settled();
      expect(() => f.host.listCommands()).toThrow('blocked');
      await settled;
      expect(passes).toBe(2);
      expect(f.names()).toEqual(['second']);
      expect(f.resolveSelection).toHaveBeenCalledTimes(1);
      expect(f.onSelectionStep).toHaveBeenCalledWith(
        'layers',
        expect.any(Number),
        undefined,
        expect.objectContaining({ repeat_count: 1, merged_mutation_count: 2 }),
      );
      await Promise.all([f.host.select({}, { refresh: ['preset'] }), f.host.select({}, { refresh: ['preset'] })]);
      expect(f.resolveSelection).toHaveBeenCalledTimes(3);
      expect(f.validateSelection).toHaveBeenCalledTimes(3);
      expect(passes).toBe(4);
    } finally {
      await f.close();
    }
  });

  it('reports a required follow-up failure and retries without losing contributions', async () => {
    const f = await setup();
    try {
      const failure = new Error('required listener failed');
      let passes = 0;
      f.service.subscribeSelection(() => {
        if (++passes === 1) f.add('first');
        if (passes === 2) throw failure;
      });
      await expect(f.host.select({})).rejects.toBe(failure);
      expect(f.onError).toHaveBeenCalledExactlyOnceWith(failure, 'apply');
      expect(f.host.status.ready).toBe(false);
      f.add('second');
      await f.host.settled();
      expect(f.names()).toEqual(['first', 'second']);
      expect(f.host.status.ready).toBe(true);
      expect(f.validateSelection).toHaveBeenCalledTimes(2);
    } finally {
      await f.close();
    }
  });

  it('revalidates a new package generation and keeps interleaved explicit requests ordered', async () => {
    const f = await setup();
    try {
      await f.host.select({});
      const seen: Array<string | undefined> = [];
      f.host.subscribeSelection((selection) => {
        seen.push(selection.profile);
      });
      const next = f.host.forOwner(owner, () => undefined);
      next.registerToolRestriction({ excludedTools: ['hidden'] });
      const first = f.host.select({ profile: 'first' });
      const second = f.host.select({ profile: 'second' });
      await Promise.all([first, second]);
      expect(seen).toEqual([undefined, 'first', 'second']);
      expect(f.resolveSelection).toHaveBeenCalledTimes(4);
      expect(f.validateSelection).toHaveBeenCalledTimes(4);
    } finally {
      await f.close();
    }
  });

  it.each([1, 2])(
    'aborts a stalled listener on startup pass %i and fences late work',
    async (stall) => {
      const f = await setup();
      const controller = new AbortController();
      const entered = gate();
      const late = gate();
      const rejected = vi.fn();
      let passes = 0;
      f.service.subscribeSelection(async (_, applied) => {
        expect(applied.startupSignal).toBe(controller.signal);
        if (++passes < stall) {
          f.add('follow_up');
          return;
        }
        entered.resolve();
        await late.promise;
        try {
          f.add('late');
        } catch (error) {
          rejected(error);
        }
        throw new Error('late rejection');
      });
      const selection = f.host.select({}, { startupSignal: controller.signal });
      await entered.promise;
      controller.abort(new Error('deadline'));
      expect(f.host.status.ready).toBe(false);
      expect(() => f.add('stale')).toThrow('deadline');
      await expect(selection).rejects.toBe(controller.signal.reason);
      await f.close();
      late.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejected).toHaveBeenCalledWith(controller.signal.reason);
      expect(f.onApplied).toHaveBeenCalledTimes(stall - 1);
      expect(f.host.status.ready).toBe(false);
    },
    4000,
  );

  it('drops the startup deadline for later live selections', async () => {
    const f = await setup();
    try {
      const controller = new AbortController();
      await f.host.select({}, { startupSignal: controller.signal });
      controller.abort();
      f.host.subscribeSelection((_, applied) => {
        expect(applied.startupSignal).toBeUndefined();
      });
      await f.host.select({ profile: 'live' });
      expect(f.host.status.ready).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('drains an owned kernel mutation before abort cleanup finishes', async () => {
    const entered = gate();
    const hold = gate();
    const f = await setup(async (tools) => {
      if (!tools.length) return;
      entered.resolve();
      await hold.promise;
    });
    const controller = new AbortController();
    f.host.subscribeSelection(async () => {
      f.add('queued');
      await new Promise(() => {});
    });
    const finished = vi.fn();
    const selection = f.host.select({}, { startupSignal: controller.signal }).finally(f.close).finally(finished);
    const rejected = expect(selection).rejects.toThrow('deadline');
    await entered.promise;
    controller.abort(new Error('deadline'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).not.toHaveBeenCalled();
    hold.resolve();
    await rejected;
    expect(finished).toHaveBeenCalledOnce();
  });
});
