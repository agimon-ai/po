import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type PresetsConfig, readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import {
  createLayerResolvers,
  migrationEntry,
  type ExtensionContext,
  type ExtensionLayerResolvers,
  resolveExtensionComposition,
  unsyncedSelectors,
} from '../../src/builders/cli/extensionAssembler';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const CONFIG_PATH = '/repo/.po/presets.yaml';
const REPOSITORY_ROOT = path.resolve(__dirname, '..', 'fixtures', 'repository');
const CONFIGURED_COPILOT_FEATURE_PACKAGES = [
  '@agimon-ai/po-team',
  '@agimon-ai/po-user-feedback',
  '@agimon-ai/po-task',
  '@agimon-ai/po-routine',
  '@agimon-ai/po-model-guidance',
  '@agimon-ai/po-gateway',
  '@agimon-ai/po-lint',
  '@agimon-ai/po-workflow',
] as const;
const CONFIGURED_DEFAULT_PACKAGES = [
  '@agimon-ai/po-help',
  '@agimon-ai/po-goal',
  '@agimon-ai/po-voice',
  '@agimon-ai/po-runner',
  '@agimon-ai/po-read',
  '@agimon-ai/po-grep',
  '@agimon-ai/po-edit',
  '@agimon-ai/po-file-edit',
  '@agimon-ai/po-calendar',
  '@agimon-ai/po-plan',
  '@agimon-ai/po-log',
  '@agimon-ai/po-mcp',
] as const;

function modes(
  layers: PresetsConfig['layers'],
  selected: string[] = Object.keys(layers),
  modeSource = CONFIG_PATH,
): PresetsConfig {
  return {
    layers,
    defaultPreset: 'test',
    preset: { test: { description: 'Test mode.', layers: selected } },
    presetSources: { test: { filePath: modeSource, baseDirectory: '/repo' } },
  };
}

function layer(
  definition: Omit<PresetsConfig['layers'][string], 'baseDirectory' | 'filePath'> = {},
  baseDirectory = '/repo',
  filePath = CONFIG_PATH,
): PresetsConfig['layers'][string] {
  return { ...definition, baseDirectory, filePath };
}

function withDefault(config: PresetsConfig, definition: NonNullable<PresetsConfig['default']>): PresetsConfig {
  return { ...config, default: definition };
}

function resolver(overrides: Partial<ExtensionLayerResolvers> = {}): ExtensionLayerResolvers {
  return {
    ownEntry: (name) => `/own/${name}.ts`,
    packageEntry: (name) => `/package/${name}.mjs`,
    optionalPackageEntry: () => undefined,
    packageEntries: (name) => [`/manifest/${name}/pi.mjs`],
    optionalPackageEntries: () => undefined,
    localEntry: () => undefined,
    localEntries: () => undefined,
    localPackageEntries: () => undefined,
    localPackageName: () => undefined,
    ...overrides,
  };
}

function context(presetsConfig: PresetsConfig, overrides: Partial<ExtensionContext> = {}): ExtensionContext {
  return {
    preset: 'test',
    layers: [...(presetsConfig.preset.test?.layers ?? [])],
    presetsConfig,
    resolvers: resolver(),
    ...overrides,
  };
}

function selectedPaths(composition: ReturnType<typeof resolveExtensionComposition>): string[] {
  return composition.selections.flatMap((selection) => (selection.path ? [selection.path] : []));
}

describe('standard extension composition', () => {
  it('discovers Calendar from its package entry', () => {
    const repository = path.resolve(__dirname, '../../../../..');
    const calendar = path.join(repository, 'layers/automation/po-calendar');
    const resolvers = createLayerResolvers(repository);
    const entries = resolvers.localPackageEntries?.(calendar, repository);
    expect(entries).toEqual([fs.realpathSync(path.join(calendar, 'dist/extensions/server.mjs'))]);
  });

  it('anchors discovery on the Po server plugin, which exists on disk', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-extension-anchor-')));
    try {
      installPoFixturePackages(root);
      const composition = resolveExtensionComposition({
        preset: 'test',
        layers: [],
        presetsConfig: modes({}, []),
        resolvers: createLayerResolvers(root),
      });
      const ownEntry = composition.packageEntries[0]!;

      expect(ownEntry).toBe(path.resolve(__dirname, '..', '..', 'src', 'extensions', 'server.ts'));
      expect(fs.existsSync(ownEntry)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('activates configured defaults before the checked-in copilot feature set', async () => {
    const config = await readPresetsConfig(
      createNodePlatform().env(REPOSITORY_ROOT),
      REPOSITORY_ROOT,
      BACKGROUND_CONTEXT,
      { homeDirectory: REPOSITORY_ROOT, environment: {}, path },
    );
    const layers = resolveLayers(config, config.defaultPreset);
    const composition = resolveExtensionComposition(
      context(config, {
        preset: config.defaultPreset,
        layers,
        resolvers: resolver(),
      }),
    );
    const defaultSelections = composition.selections.filter(({ layer: name }) => name === 'default');
    const featureSelections = composition.selections.filter(
      ({ entryKind, layer: name }) => entryKind === 'package' && name !== 'default',
    );

    expect(defaultSelections.map(({ selector }) => selector)).toEqual(CONFIGURED_DEFAULT_PACKAGES);
    expect(defaultSelections.every(({ layerIndex }) => layerIndex === -1)).toBe(true);
    expect(featureSelections.map(({ selector }) => selector)).toEqual(CONFIGURED_COPILOT_FEATURE_PACKAGES);
    expect(composition.selections.every(({ outcome }) => outcome === 'resolved')).toBe(true);
    expect(composition.packageEntries.filter((entry) => entry.startsWith('/manifest/'))).toEqual(
      [...CONFIGURED_DEFAULT_PACKAGES, ...CONFIGURED_COPILOT_FEATURE_PACKAGES].map(
        (name) => `/manifest/${name}/pi.mjs`,
      ),
    );
  });

  it('keeps artifacts available without optional file-view features', () => {
    const composition = resolveExtensionComposition(context(modes({}, [])));

    expect(composition.selections).toEqual([]);
    expect(composition.packageEntries.filter((entry) => entry.startsWith('/manifest/'))).toEqual([]);
    expect(composition.packageEntries).toContain('/package/@agimon-ai/po-artifact/extensions/server.mjs');
    expect(composition.packageEntries.filter((entry) => entry.includes('/po-wake/'))).toEqual([
      '/package/@agimon-ai/po-wake/extensions/server.mjs',
    ]);
    expect(composition.packageEntries.some((entry) => entry.includes('/po-file-edit/'))).toBe(false);
  });

  it('lists the Po anchor and fixed host packages before selected features', () => {
    const config = modes({ feature: layer({ packages: ['feature-package'] }) });
    const entries = resolveExtensionComposition(context(config)).packageEntries;

    expect(entries).toEqual([
      '/own/server.ts',
      '/package/@agimon-ai/po-mode/extensions/server.mjs',
      '/package/@agimon-ai/po-config/extensions/server.mjs',
      '/package/@agimon-ai/po-db/extensions/server.mjs',
      '/package/@agimon-ai/po-registry/extensions/server.mjs',
      '/package/@agimon-ai/po-lang/extensions/server.mjs',
      '/package/@agimon-ai/po-vault/extensions/server.mjs',
      '/package/@agimon-ai/po-environment/extensions/server.mjs',
      '/package/@agimon-ai/po-ui/extensions/server.mjs',
      '/package/@agimon-ai/po-builtin-tools/extensions/server.mjs',
      '/package/@agimon-ai/po-notification/extensions/server.mjs',
      '/package/@agimon-ai/po-profile/extensions/server.mjs',
      '/package/@agimon-ai/po-blocker/extensions/server.mjs',
      '/package/@agimon-ai/po-home/extensions/server.mjs',
      '/package/@agimon-ai/po-intelligence/extensions/server.mjs',
      '/package/@agimon-ai/po-wake/extensions/server.mjs',
      '/package/@agimon-ai/po-preset/extensions/server.mjs',
      '/package/@agimon-ai/po-skill/extensions/server.mjs',
      '/package/@agimon-ai/po-domain/extensions/server.mjs',
      '/package/@agimon-ai/po-artifact/extensions/server.mjs',
      '/package/@agimon-ai/po-author/extensions/server.mjs',
      '/package/@agimon-ai/po-autocompact/extensions/server.mjs',
      '/package/@agimon-ai/po-scaffold/extensions/server.mjs',
      '/package/@agimon-ai/po-infinite-canvas/extensions/server.mjs',
      '/package/@agimon-ai/po-approval/extensions/server.mjs',
      '/package/@agimon-ai/po-review/extensions/server.mjs',
      '/package/@agimon-ai/po-session-mcp/extensions/server.mjs',
      '/package/@agimon-ai/po-federation/extensions/server.mjs',
      '/package/@agimon-ai/po-pi-extension/extensions/server.mjs',
      '/package/@agimon-ai/po-remote/extensions/server.mjs',
      '/package/@agimon-ai/po-audit-trail/extensions/server.mjs',
      '/manifest/feature-package/pi.mjs',
      '/package/@agimon-ai/po-cache/extensions/server.mjs',
      '/package/@agimon-ai/po-network/extensions/server.mjs',
    ]);
  });

  it('loads autocompact and blockers once even with legacy default and named preset selections', () => {
    const legacy = layer({ packages: ['@agimon-ai/po-autocompact', '@agimon-ai/po-blocker'] });
    const config = withDefault(modes({ legacy }), legacy);
    const composition = resolveExtensionComposition(context(config));
    expect(composition.packageEntries.filter((entry) => entry.includes('po-blocker'))).toEqual([
      '/package/@agimon-ai/po-blocker/extensions/server.mjs',
    ]);
    expect(composition.packageEntries.filter((entry) => entry.includes('po-autocompact'))).toEqual([
      '/package/@agimon-ai/po-autocompact/extensions/server.mjs',
    ]);
  });

  it('preserves authored layer, entry, and manifest order', () => {
    const config = modes({
      first: layer({ extensions: ['first-own'], packages: ['multi'] }),
      second: layer({ packages: ['last'] }),
    });
    const composition = resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          packageEntries: (name) =>
            name === 'multi' ? ['/manifest/multi/a.mjs', '/manifest/multi/b.mjs'] : [`/manifest/${name}/pi.mjs`],
        }),
      }),
    );

    expect(selectedPaths(composition)).toEqual([
      '/own/first-own.ts',
      '/manifest/multi/a.mjs',
      '/manifest/multi/b.mjs',
      '/manifest/last/pi.mjs',
    ]);
    expect(
      composition.selections.map(({ layer: name, layerIndex, entryIndex, manifestIndex }) => ({
        name,
        layerIndex,
        entryIndex,
        manifestIndex,
      })),
    ).toEqual([
      { name: 'first', layerIndex: 0, entryIndex: 0, manifestIndex: 0 },
      { name: 'first', layerIndex: 0, entryIndex: 1, manifestIndex: 0 },
      { name: 'first', layerIndex: 0, entryIndex: 1, manifestIndex: 1 },
      { name: 'second', layerIndex: 1, entryIndex: 0, manifestIndex: 0 },
    ]);
  });

  it('retains repeated authored occurrences while deduplicating activation by canonical path', () => {
    const config = modes({ repeated: layer({ packages: ['same'] }) }, ['repeated', 'repeated']);
    const composition = resolveExtensionComposition(context(config));

    expect(composition.layers.map(({ name }) => name)).toEqual(['repeated', 'repeated']);
    expect(composition.selections).toHaveLength(2);
    expect(composition.selections.map(({ layerIndex }) => layerIndex)).toEqual([0, 1]);
    expect(composition.packageEntries.filter((entry) => entry === '/manifest/same/pi.mjs')).toHaveLength(1);
  });

  it('deduplicates path aliases without collapsing different package identities', () => {
    const config = modes({
      aliases: layer({ packages: ['first', 'second'] }),
    });
    const composition = resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          packageEntries: (name) => (name === 'first' ? ['/resolved/pkg/../pkg/pi.mjs'] : ['/resolved/pkg/pi.mjs']),
        }),
      }),
    );

    expect(composition.selections).toHaveLength(2);
    expect(composition.packageEntries.filter((entry) => entry.includes('/resolved/pkg'))).toHaveLength(1);
  });

  it('retains default and named-layer provenance with opaque package config', () => {
    const config = withDefault(
      modes({
        feature: layer(
          { packages: [{ name: 'feature-configured', config: { source: 'feature' } }] },
          '/repository',
          '/repository/.po/presets.yaml',
        ),
      }),
      layer(
        {
          packages: [
            {
              name: 'default-configured',
              config: { z: 1, nested: { disabled: null }, list: [null, { value: true }] },
            },
          ],
        },
        '/global/.po',
        '/global/.po/presets.yaml',
      ),
    );
    const composition = resolveExtensionComposition(context(config));

    expect(composition.layers).toEqual([
      { name: 'feature', index: 0, sourceFile: '/repository/.po/presets.yaml', baseDirectory: '/repository' },
    ]);
    expect(composition.selections[0]).toMatchObject({
      layer: 'default',
      layerIndex: -1,
      selector: 'default-configured',
      sourceFile: '/global/.po/presets.yaml',
      baseDirectory: '/global/.po',
      config: { z: 1, nested: { disabled: null }, list: [null, { value: true }] },
    });
    expect(composition.selections[1]).toMatchObject({
      layer: 'feature',
      layerIndex: 0,
      selector: 'feature-configured',
      sourceFile: '/repository/.po/presets.yaml',
      baseDirectory: '/repository',
      config: { source: 'feature' },
    });
  });

  it('records missing optional packages instead of silently dropping them', () => {
    const config = modes({
      optional: layer({ packages: [{ name: 'absent', optional: true, config: { reason: null } }] }),
    });
    const composition = resolveExtensionComposition(context(config));

    expect(composition.selections).toEqual([
      expect.objectContaining({
        selector: 'absent',
        optional: true,
        outcome: 'missing-optional',
        diagnostic: expect.stringContaining('unavailable'),
        config: { reason: null },
      }),
    ]);
    expect(composition.packageEntries.some((entry) => entry.includes('absent'))).toBe(false);
  });

  it('turns optional resolver failures into retained diagnostics', () => {
    const config = modes({ optional: layer({ packages: [{ name: 'broken', optional: true }] }) });
    const composition = resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          optionalPackageEntries: () => {
            throw new Error('invalid package manifest');
          },
        }),
      }),
    );

    expect(composition.selections[0]).toMatchObject({
      outcome: 'missing-optional',
      diagnostic: 'invalid package manifest',
    });
  });

  it('fails required packages that declare no Po contribution', () => {
    const config = modes({ required: layer({ packages: ['missing-manifest'] }) });

    expect(() =>
      resolveExtensionComposition(
        context(config, {
          resolvers: resolver({
            packageEntries: (name) => (name === 'missing-manifest' ? [] : [`/manifest/${name}/pi.mjs`]),
          }),
        }),
      ),
    ).toThrow('declares no Po server, web or MCP contribution');
  });

  it('fails when a required configured default declares no Po contribution', () => {
    const config = withDefault(modes({}, []), layer({ packages: ['required-default'] }));

    expect(() =>
      resolveExtensionComposition(
        context(config, {
          resolvers: resolver({
            packageEntries: (name) => (name === 'required-default' ? [] : [`/manifest/${name}/pi.mjs`]),
          }),
        }),
      ),
    ).toThrow('Layer "default" package "required-default" declares no Po server, web or MCP contribution.');
  });

  it('preserves explicit package subpaths and standard manifest results without curated adapters', () => {
    const config = modes({
      feature: layer({ packages: ['@agimon-ai/po-plan', '@scope/tool/extensions/custom'] }),
    });
    const composition = resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          packageEntries: (name) =>
            name === '@agimon-ai/po-plan' ? ['/manifest/po-plan/extensions/pi.mjs'] : ['/exports/custom.mjs'],
        }),
      }),
    );

    expect(selectedPaths(composition)).toEqual(['/manifest/po-plan/extensions/pi.mjs', '/exports/custom.mjs']);
    expect(selectedPaths(composition).some((entry) => entry.includes('/extensions/po'))).toBe(false);
  });

  it.each([
    '@agimon-ai/po-cli',
    '@agimon-ai/po-cli/extensions/pi',
    '@agimon-ai/po-approval',
    '@agimon-ai/po-review',
    '@agimon-ai/po-artifact',
    '@agimon-ai/po-artifact/extensions/server',
    '@agimon-ai/po-author',
    '@agimon-ai/po-scaffold',
    '@agimon-ai/po-intelligence',
    '@agimon-ai/po-wake',
    '@agimon-ai/po-cache',
    '@agimon-ai/po-cache/extensions/pi',
    '@agimon-ai/po-config',
    '@agimon-ai/po-config/extensions/pi',
    '@agimon-ai/po-db',
    '@agimon-ai/po-registry',
    '@agimon-ai/po-db/extensions/server',
    '@agimon-ai/po-registry/extensions/server',
    '@agimon-ai/po-vault',
    '@agimon-ai/po-vault/extensions/server',
    '@agimon-ai/po-environment',
    '@agimon-ai/po-environment/extensions/server',
    '@agimon-ai/po-domain',
    '@agimon-ai/po-domain/extensions/pi',
    '@agimon-ai/po-ui',
    '@agimon-ai/po-builtin-tools',
  ])('rejects fixed core package selection from named layers and default: %s', (packageName) => {
    const namedLayerConfig = modes({ invalid: layer({ packages: [packageName] }) });
    const defaultConfig = withDefault(modes({}, []), layer({ packages: [packageName] }));

    expect(() => resolveExtensionComposition(context(namedLayerConfig))).toThrow('cannot select fixed Po host package');
    expect(() => resolveExtensionComposition(context(defaultConfig))).toThrow(
      `Layer "default" cannot select fixed Po host package "${packageName.split('/extensions/')[0]}"`,
    );
  });

  it('rejects a local package whose manifest identity duplicates fixed core', () => {
    const config = modes({ invalid: layer({ packages: ['./local-config'] }) });

    expect(() =>
      resolveExtensionComposition(
        context(config, {
          resolvers: resolver({
            localPackageName: () => '@agimon-ai/po-config',
            localPackageEntries: () => ['/repo/local-config/pi.mjs'],
          }),
        }),
      ),
    ).toThrow('cannot select fixed Po host package');
  });

  it('leaves unsynced packages out with a diagnostic when tolerating unsynced entries', () => {
    const config = modes({
      local: layer({ packages: ['./unbuilt', 'not-installed', 'ready'] }, '/declaring/root'),
    });
    const resolvers = resolver({
      localPackageEntries: () => {
        throw new Error('Native package @local/unbuilt must export its built poServer dist');
      },
      packageEntries: (name) => {
        if (name === 'not-installed') throw new Error('Cannot resolve configured package "not-installed".');
        return [`/manifest/${name}/pi.mjs`];
      },
    });

    expect(() => resolveExtensionComposition(context(config, { resolvers }))).toThrow('built poServer dist');
    const composition = resolveExtensionComposition(context(config, { resolvers, tolerateUnsynced: true }));

    expect(composition.selections).toEqual([
      expect.objectContaining({ selector: './unbuilt', optional: false, outcome: 'missing-optional' }),
      expect.objectContaining({
        selector: 'not-installed',
        outcome: 'missing-optional',
        diagnostic: expect.stringContaining('Cannot resolve'),
      }),
      expect.objectContaining({ selector: 'ready', outcome: 'resolved', path: '/manifest/ready/pi.mjs' }),
    ]);
    expect(unsyncedSelectors([composition])).toEqual(['./unbuilt', 'not-installed']);
  });

  it('still rejects a fixed core package when tolerating unsynced entries', () => {
    const config = modes({ invalid: layer({ packages: ['@agimon-ai/po-config'] }) });

    expect(() => resolveExtensionComposition(context(config, { tolerateUnsynced: true }))).toThrow(
      'cannot select fixed Po host package',
    );
  });

  it('keeps two local packages with the same non-core manifest name when their paths differ', () => {
    const config = modes({
      first: layer({ packages: ['./v1'] }),
      second: layer({ packages: ['./v2'] }),
    });
    const composition = resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          localPackageName: () => '@repository/shared',
          localPackageEntries: (specifier) => [`/repo/${specifier.slice(2)}/pi.mjs`],
        }),
      }),
    );

    expect(selectedPaths(composition)).toEqual(['/repo/v1/pi.mjs', '/repo/v2/pi.mjs']);
    expect(composition.packageEntries).toEqual(expect.arrayContaining(['/repo/v1/pi.mjs', '/repo/v2/pi.mjs']));
  });

  it('reports missing required local extensions and packages with declaring roots', () => {
    const extensionConfig = modes({ broken: layer({ extensions: ['./missing.ts'] }, '/declaring/root') });
    expect(() => resolveExtensionComposition(context(extensionConfig))).toThrow(
      'extension "./missing.ts" does not resolve under /declaring/root',
    );

    const packageConfig = modes({ broken: layer({ packages: ['./missing'] }, '/declaring/root') });
    expect(() => resolveExtensionComposition(context(packageConfig))).toThrow(
      'package "./missing" does not resolve under /declaring/root',
    );
  });

  it('passes local extension and package paths through the declaring base directory', () => {
    const config = modes({
      local: layer({ extensions: ['./extension.ts'], packages: ['./package'] }, '/declaring/root'),
    });
    const seen: Array<[string, string, string]> = [];
    resolveExtensionComposition(
      context(config, {
        resolvers: resolver({
          localEntries: (specifier, baseDirectory) => {
            seen.push(['extension', specifier, baseDirectory]);
            return ['/declaring/root/extension.ts'];
          },
          localPackageEntries: (specifier, baseDirectory) => {
            seen.push(['package', specifier, baseDirectory]);
            return ['/declaring/root/package/pi.mjs'];
          },
        }),
      }),
    );

    expect(seen).toEqual([
      ['extension', './extension.ts', '/declaring/root'],
      ['package', './package', '/declaring/root'],
    ]);
  });

  it('keeps repeated declarations visible while deduplicating configured-default activation', () => {
    const repeatedPackages = ['@agimon-ai/po-workflow', '@agimon-ai/po-mcp'];
    const config = withDefault(
      modes({
        workflow: layer({ packages: ['@agimon-ai/po-workflow'] }),
        mcp: layer({ packages: ['@agimon-ai/po-mcp'] }),
      }),
      layer({ packages: repeatedPackages }),
    );
    const composition = resolveExtensionComposition(context(config));

    expect(
      composition.selections.map(({ layer: name, layerIndex, selector }) => ({ name, layerIndex, selector })),
    ).toEqual([
      { name: 'default', layerIndex: -1, selector: '@agimon-ai/po-workflow' },
      { name: 'default', layerIndex: -1, selector: '@agimon-ai/po-mcp' },
      { name: 'workflow', layerIndex: 0, selector: '@agimon-ai/po-workflow' },
      { name: 'mcp', layerIndex: 1, selector: '@agimon-ai/po-mcp' },
    ]);
    const expectedDefaults = repeatedPackages.map((name) => `/manifest/${name}/pi.mjs`);
    expect(composition.packageEntries.filter((entry) => entry.startsWith('/manifest/'))).toEqual(expectedDefaults);
    expect(composition.packageEntries.slice(-2)).toEqual([
      '/package/@agimon-ai/po-cache/extensions/server.mjs',
      '/package/@agimon-ai/po-network/extensions/server.mjs',
    ]);
  });

  it('keeps fingerprints stable across opaque object key order', () => {
    const first = modes({
      configured: layer({ packages: [{ name: 'feature', config: { b: 2, a: { y: null, x: 1 } } }] }),
    });
    const second = modes({
      configured: layer({ packages: [{ name: 'feature', config: { a: { x: 1, y: null }, b: 2 } }] }),
    });

    expect(resolveExtensionComposition(context(first)).fingerprint).toBe(
      resolveExtensionComposition(context(second)).fingerprint,
    );
  });

  it.each([
    [
      'layer order',
      (config: PresetsConfig) => ({
        ...config,
        preset: { test: { description: 'Test mode.', layers: ['two', 'one'] } },
      }),
    ],
    [
      'mode provenance',
      (config: PresetsConfig) => ({
        ...config,
        presetSources: { test: { filePath: '/other/presets.yaml', baseDirectory: '/other' } },
      }),
    ],
    [
      'layer provenance',
      (config: PresetsConfig) => ({
        ...config,
        layers: { ...config.layers, one: { ...config.layers.one!, filePath: '/other/presets.yaml' } },
      }),
    ],
    ['resolved path', (config: PresetsConfig) => config],
    [
      'opaque config',
      (config: PresetsConfig) => ({
        ...config,
        layers: { ...config.layers, one: layer({ packages: [{ name: 'one', config: { changed: true } }] }) },
      }),
    ],
  ])('changes the fingerprint when %s changes', (_label, mutate) => {
    const original = modes({
      one: layer({ packages: [{ name: 'one', config: { changed: false } }] }),
      two: layer({ packages: ['two'] }),
    });
    const changed = mutate(original);
    const baseFingerprint = resolveExtensionComposition(context(original)).fingerprint;
    const changedContext =
      _label === 'resolved path'
        ? context(changed, { resolvers: resolver({ packageEntries: (name) => [`/different/${name}.mjs`] }) })
        : context(changed);

    expect(resolveExtensionComposition(changedContext).fingerprint).not.toBe(baseFingerprint);
  });

  it('changes the fingerprint when an optional package becomes available', () => {
    const config = modes({ optional: layer({ packages: [{ name: 'optional', optional: true }] }) });
    const missing = resolveExtensionComposition(context(config));
    const installed = resolveExtensionComposition(
      context(config, { resolvers: resolver({ optionalPackageEntries: () => ['/installed/optional.mjs'] }) }),
    );

    expect(installed.fingerprint).not.toBe(missing.fingerprint);
  });

  it('changes the fingerprint when selected features change', () => {
    const base = resolveExtensionComposition(context(modes({}, [])));
    const featureChanged = resolveExtensionComposition(
      context(modes({ workflow: layer({ packages: ['@agimon-ai/po-workflow'] }) })),
    );

    expect(featureChanged.fingerprint).not.toBe(base.fingerprint);
  });
});

it('confines admitted migration modules to the canonical package directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-migration-entry-'));
  try {
    const dir = path.join(root, 'pkg');
    fs.mkdirSync(dir);
    const files = createNodePlatform().env(root);
    const built = path.join(dir, 'migrations.mjs');
    fs.writeFileSync(built, 'export default []');
    await expect(migrationEntry(files, dir, './migrations.mjs')).resolves.toBe(fs.realpathSync(built));
    const outside = path.join(root, 'outside.mjs');
    fs.writeFileSync(outside, 'export default []');
    fs.symlinkSync(outside, path.join(dir, 'link.mjs'));
    await expect(migrationEntry(files, dir, './link.mjs')).rejects.toThrow('escapes package');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
