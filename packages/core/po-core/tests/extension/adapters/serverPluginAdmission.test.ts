import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot } from '../../../src/extensions/effectExtensionFile';
import {
  admitEffectServerPlugin,
  defineEffectServerPlugin,
  type PoEffectServerPlugin,
} from '../../../src/extensions/effectServerPlugin';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
} from '../../../src/schemas/hostServiceContracts';
import { PoServerScope } from '../../../src/server/serverScope';
import { scopePlugin } from '../../support/effectPlugin';

describe('server plugin admission', () => {
  it('admits a well-formed plugin unchanged', () => {
    const plugin = scopePlugin('fine');
    expect(admitEffectServerPlugin(plugin)).toBe(plugin);
  });

  it('keeps media release support independent of exclusive handoff', () => {
    const legacy = defineRoot(Effect.void, { exclusive: true });
    expect(legacy).not.toHaveProperty('enforcesMediaReleaseObligations');
    for (const flag of [true, false]) {
      const root = defineRoot(Effect.void, { exclusive: !flag, enforcesMediaReleaseObligations: flag });
      expect(root.enforcesMediaReleaseObligations).toBe(flag);
      expect(root.handoffMode).toBe(flag ? 'overlap' : 'exclusive');
      const plugin = { ...scopePlugin('fine'), session: { roots: [legacy, root], contributions: {} } };
      expect(admitEffectServerPlugin(plugin)).toBe(plugin);
    }
  });

  it.each(['true', 1, null])('rejects invalid media release support %j with or without a declaration', (flag) => {
    // @ts-expect-error JavaScript callers can supply malformed root options.
    const root = defineRoot(Effect.void, { enforcesMediaReleaseObligations: flag });
    const plugin = { ...scopePlugin('bad'), host: { roots: [root], contributions: {} } };
    for (const declaration of [undefined, { packageName: plugin.name }]) {
      expect(() => admitEffectServerPlugin(plugin, declaration)).toThrow(/host root.*enforcesMediaReleaseObligations/);
    }
  });

  it.each([
    ['an unsupported ABI', (plugin: PoEffectServerPlugin) => ({ ...plugin, abi: 999 }), /abi/],
    ['an empty name', (plugin: PoEffectServerPlugin) => ({ ...plugin, name: '' }), /name/],
    ['malformed injects', (plugin: PoEffectServerPlugin) => ({ ...plugin, injects: { session: 'x' } }), /injects/],
    [
      'a non-function providerOverrides',
      (plugin: PoEffectServerPlugin) => ({ ...plugin, providerOverrides: 'x' }),
      /providerOverrides/,
    ],
    [
      'a root without a layer',
      (plugin: PoEffectServerPlugin) => ({
        ...plugin,
        session: { ...plugin.session!, roots: [{ ...plugin.session!.roots[0]!, layer: {} }] },
      }),
      /session root is malformed/,
    ],
    [
      'a contribution that is not an Effect contribution',
      (plugin: PoEffectServerPlugin) => ({
        ...plugin,
        session: { ...plugin.session!, contributions: { tools: [{}] } },
      }),
      /session 'tools' contribution is malformed/,
    ],
  ])('rejects %s', (_label, mutate, reason) => {
    expect(() => admitEffectServerPlugin(mutate(scopePlugin('bad')))).toThrow(reason);
  });

  it('rejects a non-object default export', () => {
    expect(() => admitEffectServerPlugin(undefined)).toThrow(/is not admissible/);
  });

  it('mounts nothing from a batch that contains one malformed plugin', async () => {
    const scope = await PoServerScope.open('host');
    const applied = vi.fn();
    const good = scopePlugin('good', applied, { level: 'host' });
    const bad = { ...scopePlugin('bad', undefined, { level: 'host' }), abi: 999 } as unknown as PoEffectServerPlugin;
    try {
      await expect(scope.install([good, bad])).rejects.toThrow(/'bad' is not admissible/);
      expect(applied).not.toHaveBeenCalled();
      expect(scope.loadedPackages()).toEqual([]);
    } finally {
      await scope.dispose();
    }
  });

  it('admits declared optionalHostCapabilities on roots and aggregates them cumulatively', () => {
    const hostRoot = defineRoot(Effect.void, { optionalHostCapabilities: [PO_HOST_NETWORK_CONTRACT] });
    const sessionRoot = defineRoot(Effect.void, {
      optionalHostCapabilities: [PO_HOST_TERMINAL_CONTRACT, PO_MODULE_LOADER_CONTRACT],
    });
    const plugin = defineEffectServerPlugin({
      name: 'optional-host-ok',
      host: { roots: [hostRoot], contributions: {} },
      session: { roots: [sessionRoot], contributions: {} },
    });
    expect(admitEffectServerPlugin(plugin)).toBe(plugin);
    expect(plugin.optionalHostCapabilities?.host).toEqual([PO_HOST_NETWORK_CONTRACT]);
    expect(plugin.optionalHostCapabilities?.session).toEqual([
      PO_HOST_NETWORK_CONTRACT,
      PO_HOST_TERMINAL_CONTRACT,
      PO_MODULE_LOADER_CONTRACT,
    ]);
  });

  it('rejects non-host capabilities, malformed entries, and undeclared plugin-level optionalHostCapabilities', () => {
    const nonHostRoot = defineRoot(Effect.void, { optionalHostCapabilities: [PO_FS_CONTRACT] });
    const nonHostPlugin = defineEffectServerPlugin({
      name: 'bad-optional-non-host',
      host: { roots: [nonHostRoot], contributions: {} },
    });
    expect(() => admitEffectServerPlugin(nonHostPlugin)).toThrow(/invalid optionalHostCapabilities/);

    const badRoot = defineRoot(Effect.void, {
      // @ts-expect-error JavaScript callers can pass non-tags.
      optionalHostCapabilities: ['not-a-tag'],
    });
    const badPlugin = { ...scopePlugin('bad-optional-shape'), host: { roots: [badRoot], contributions: {} } };
    expect(() => admitEffectServerPlugin(badPlugin)).toThrow(/invalid optionalHostCapabilities/);

    const smuggled = {
      ...scopePlugin('smuggled-optional', undefined, { level: 'host' }),
      optionalHostCapabilities: { host: [PO_HOST_NETWORK_CONTRACT] },
    };
    expect(() => admitEffectServerPlugin(smuggled)).toThrow(/undeclared capability/);
  });
});
