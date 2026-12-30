import { type PoHeadlessExecutionContext, type PoHeadlessSelectionChange } from '@agimon-ai/po-core/headless';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type PoServerBundleEntry } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

const candidate: PoServerBundleEntry = {
  packageName: '@test/old-plugin',
  entry: './src/server.ts',
  module: './server.mjs',
  scopes: ['session'],
  owners: [{ preset: 'development', layer: 'tools' }],
  required: false,
};

async function host(): Promise<{ host: HeadlessHost }> {
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const created = new HeadlessHost(root, {
    candidates: [candidate],
    selection: { preset: 'development', activeLayers: [], domains: [], state: {} },
    applyTools: () => undefined,
    applyResources: () => undefined,
    onError: vi.fn(),
    onApplied: vi.fn(),
    context: (selection) => ({ selection }) as unknown as PoHeadlessExecutionContext,
  });
  return { host: created };
}

describe('HeadlessHost retired vocabulary', () => {
  it('names the replacement when changeSelection sends majorMode', async () => {
    const change = { axis: 'majorMode', majorMode: 'copilot' } as unknown as PoHeadlessSelectionChange;

    await expect((await host()).host.changeSelection(change)).rejects.toThrow(
      'Unknown selection axis "majorMode". The axis was renamed to "preset".',
    );
  });

  it('names the replacement when select patches majorMode', async () => {
    await expect((await host()).host.select({ majorMode: 'copilot' } as never)).rejects.toThrow(
      'Unknown selection axis "majorMode". The axis was renamed to "preset".',
    );
  });

  it('refuses the old mode state key in changeSelection and select', async () => {
    const message = "state key 'minor-mode' was renamed to 'mode'.";
    const change: PoHeadlessSelectionChange = { axis: 'state', key: 'minor-mode', values: ['plan'] };
    await expect((await host()).host.changeSelection(change)).rejects.toThrow(message);
    await expect((await host()).host.select({ state: { 'minor-mode': ['plan'] } })).rejects.toThrow(message);
  });

  it('refuses a contribution gated on the old mode state key', async () => {
    const owned = (await host()).host.forOwner(candidate, () => undefined);
    let failure: unknown;
    try {
      owned.registerResource({
        name: 'old',
        kind: 'context',
        read: async () => 'old',
        when: { state: { 'minor-mode': 'help' } },
      } as never);
    } catch (error) {
      failure = error;
    }

    expect((failure as Error).message).toBe("@test/old-plugin: state key 'minor-mode' was renamed to 'mode'.");
  });

  it.each([[{ kind: 'minor', mode: 'help' }], [{ kind: 'mode', mode: 'help' }]])(
    'refuses a contribution gated on the old attribution %j',
    async (attribution) => {
      const owned = (await host()).host.forOwner(candidate, () => undefined);
      let failure: unknown;
      try {
        owned.registerResource({
          name: 'old',
          kind: 'context',
          read: async () => 'old',
          when: { attribution },
        } as never);
      } catch (error) {
        failure = error;
      }

      expect((failure as Error).message).toBe(
        "@test/old-plugin: attribution kind 'minor' was renamed to 'mode', and attribution.mode to name.",
      );
    },
  );
});
