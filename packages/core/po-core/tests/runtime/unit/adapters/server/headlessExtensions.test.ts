import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_EXTENSIONS_OWNER,
  PO_EXTENSIONS_STATE,
  PoHeadlessHost,
  type PoHeadlessHostService,
  sessionExtensionReceipt,
} from '../../../../../src/exports/headless';
import type { PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { assertPackageEntryType, PO_CONTEXT_ENTRY_TYPE } from '../../../../../src/services/contextProjection';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

const entry = (packageName: string, layer: string, contentRevision?: string): PoServerBundleEntry => ({
  packageName,
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: false,
  owners: [{ preset: layer === 'default' ? 'development' : 'po:unselected-layers', layer }],
  ...(contentRevision === undefined ? {} : { contentRevision }),
});

const preset = entry(PO_EXTENSIONS_OWNER, 'default');
const review = (revision: string) => entry('@acme/review', 'review', revision);

/** A host whose workspace offers the `review` layer, and the host as two packages see it. */
async function setup(onError = vi.fn(), applyResources = vi.fn()) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const host = new HeadlessHost(root, {
    onError,
    candidates: [preset, review('r1')],
    selection: { preset: 'development', activeLayers: [], domains: [] },
    context: (selection) => ({ selection, sessionId: 'session-1' }) as never,
    applyTools: () => undefined,
    applyResources,
    extensionLayers: () => ['review', 'default'],
  });
  host.setAvailableSources([preset.packageName, '@acme/review']);
  await host.select({});
  await root.bind(PoHeadlessHost, host);
  const as = async (owner: PoServerBundleEntry) => {
    let view: PoHeadlessHostService | undefined;
    await root.install([
      {
        declaration: owner,
        plugin: headlessPlugin(owner.packageName, (service) => {
          view = service;
        }),
      },
    ]);
    return view!;
  };
  return { host, presetView: await as(preset), otherView: await as(entry('@acme/other', 'default')) };
}

describe('approved extension layers', () => {
  it('projects current skill text and description without reapplying the selection', async () => {
    const { host, presetView } = await setup();
    try {
      let status = 'offline';
      const registration = presetView.registerResource({
        name: 'dynamic',
        kind: 'skill',
        read: () => 'Guide',
        get description() {
          return status;
        },
        liveSkill: (text) => text + ': ' + status,
      });
      await vi.waitFor(() => expect(host.readSkill('dynamic')).toBe('Guide: offline'));
      status = 'connected';
      expect(host.readSkill('dynamic')).toBe('Guide: connected');
      expect(host.listSkills()).toContainEqual({ name: 'dynamic', description: status });
      registration.dispose();
      await vi.waitFor(() => expect(host.readSkill('dynamic')).toBeUndefined());
    } finally {
      await host.close();
    }
  });
  it('reports unexpected refresh failures on registration and removal', async () => {
    const onError = vi.fn();
    const applyResources = vi.fn();
    const { host, presetView } = await setup(onError, applyResources);
    const failure = new Error('Refresh rejected before apply');
    applyResources.mockRejectedValueOnce(failure);
    try {
      const registration = presetView.registerResource({ name: 'late', kind: 'context', read: () => '' });
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      applyResources.mockRejectedValueOnce(failure);
      registration.dispose();
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
      for (const [error, phase] of onError.mock.calls) {
        expect(phase).toBe('apply');
        expect(error).toEqual(new Error(`Kernel slots failed to apply: resources: ${failure.message}`));
      }
    } finally {
      applyResources.mockReset();
      await host.close();
    }
  });

  it('isolates stalled apply reads, preserves order and retries on a live request', async () => {
    const { host, presetView } = await setup();
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      let finish!: (text: string) => void;
      const slow = new Promise<string>((resolve) => {
        finish = resolve;
      });
      presetView.registerResource({
        name: 'slow',
        kind: 'context',
        read: (context) => {
          signal = context.signal;
          return slow;
        },
      });
      presetView.registerResource({ name: 'next', kind: 'context', read: () => 'ready' });
      const selected = host.select({});
      await vi.advanceTimersByTimeAsync(6_000);
      await selected;
      expect(signal?.aborted).toBe(true);
      expect(host.appliedResources.map((item) => item.name)).toEqual(['next']);
      finish('late');
      expect((await host.readResources()).map((item) => item.name)).toEqual(['slow', 'next']);
      expect(host.appliedResources.map((item) => item.name)).toEqual(['next']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers declared layers with their builds and never the default layer', async () => {
    const { host } = await setup();
    expect(host.sessionExtensions()).toEqual([
      { layer: 'review', packages: [{ packageName: '@acme/review', contentRevision: 'r1' }] },
    ]);
    const [offer] = host.sessionExtensions();
    expect(host.sessionExtensions()[0]).toBe(offer);
    expect(Object.isFrozen(offer!.packages[0])).toBe(true);
    expect(host.isSourceActive('@acme/review')).toBe(false);
  });

  it('activates a layer only from a receipt the extensions owner records, and drops it on rebuild', async () => {
    const { host, presetView, otherView } = await setup();
    const [offer] = host.sessionExtensions();
    const receipt = sessionExtensionReceipt(offer!);

    await expect(
      otherView.changeSelection({ axis: 'state', key: PO_EXTENSIONS_STATE, values: [receipt] }),
    ).rejects.toThrow(`Only ${PO_EXTENSIONS_OWNER}`);
    expect(host.isSourceActive('@acme/review')).toBe(false);

    await presetView.changeSelection({ axis: 'state', key: PO_EXTENSIONS_STATE, values: [receipt] });
    expect(host.context.selection.extraLayers).toEqual(['review']);
    expect(host.isSourceActive('@acme/review')).toBe(true);

    // A caller cannot name an extra layer directly; the host derives it from receipts.
    await host.select({ extraLayers: ['other'] });
    expect(host.context.selection.extraLayers).toEqual(['review']);

    // A rebuilt package makes a different receipt, so the saved approval stops matching.
    host.replaceCandidates([preset, review('r2')]);
    await host.select({});
    expect(host.context.selection.extraLayers).toBeUndefined();
    expect(host.isSourceActive('@acme/review')).toBe(false);
    expect(host.context.selection.state?.[PO_EXTENSIONS_STATE]).toEqual([receipt]);
  });

  it('keeps packages from journaling the selection a reopen restores, so they cannot forge an approval', () => {
    expect(() => assertPackageEntryType(PO_CONTEXT_ENTRY_TYPE)).toThrow('Only the Po host');
    expect(() => assertPackageEntryType('fixture-settled')).not.toThrow();
  });
});
