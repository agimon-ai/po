import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PO_DIR, poConfigCandidates } from '../src/exports/layeredConfig';
import { layerEntries, type PresetsConfig, resolveLayers, resolvePackageConfigurations } from '../src/exports/presets';
import { readPoConfigSourcesAsync } from '../src/services/layeredConfig';

import '@agimon-ai/po-host-node';

import { readPresetsConfig } from '../src/services/presetConfig';
import { readPresetsConfigLenient } from '../src/services/presetConfig';
import { testFs, ioContext } from './testFs';

describe('preset configuration', () => {
  let root: string;
  /** Isolated home, so a developer's own ~/.po never reaches these tests. */
  let home: string;
  let globalPo: string;

  const load = (): Promise<PresetsConfig> =>
    readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined });

  function writeRepoModes(contents: string): void {
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), contents);
  }

  function writeGlobalModes(contents: string): void {
    fs.mkdirSync(globalPo, { recursive: true });
    fs.writeFileSync(path.join(globalPo, 'presets.yaml'), contents);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-presets-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-presets-home-'));
    globalPo = path.join(home, '.po');
    fs.mkdirSync(path.join(root, '.po'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each(['presets.yaml', 'domains.yaml', 'profiles.yaml'])(
    'discovers only Po sources for %s and retains their relative-path roots',
    async (fileName) => {
      expect(PO_DIR).toBe('.po');
      const legacyDirectories = [path.join(home, '.pi', '.doom'), path.join(root, '.doom')];
      for (const directory of legacyDirectories) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, fileName), 'invalid: [yaml\n');
      }
      expect(poConfigCandidates(fileName, root, home, undefined, path)).toEqual([
        { filePath: path.join(globalPo, fileName), baseDirectory: globalPo },
        { filePath: path.join(root, '.po', fileName), baseDirectory: root },
      ]);
      expect(await readPoConfigSourcesAsync(testFs, fileName, root, ioContext, home, undefined, path)).toEqual([]);
      fs.mkdirSync(globalPo, { recursive: true });
      fs.writeFileSync(path.join(globalPo, fileName), 'marker: global\n');
      fs.writeFileSync(path.join(root, '.po', fileName), 'marker: repository\n');
      expect(
        (await readPoConfigSourcesAsync(testFs, fileName, root, ioContext, home, undefined, path)).map(
          ({ baseDirectory, document }) => ({
            baseDirectory,
            document,
          }),
        ),
      ).toEqual([
        { baseDirectory: globalPo, document: { marker: 'global' } },
        { baseDirectory: root, document: { marker: 'repository' } },
      ]);
      for (const directory of legacyDirectories) {
        expect(fs.readFileSync(path.join(directory, fileName), 'utf8')).toBe('invalid: [yaml\n');
      }
    },
  );

  it('uses admitted home for preset sources and organization activation, not ambient home', async () => {
    const selected = path.join(home, 'selected');
    fs.mkdirSync(selected);
    fs.mkdirSync(globalPo, { recursive: true });
    // Reading the ambient home would fail on either of these files.
    fs.writeFileSync(path.join(globalPo, 'presets.yaml'), 'invalid: [yaml');
    fs.writeFileSync(path.join(globalPo, 'org-plugin-activation.json'), 'invalid');
    fs.writeFileSync(path.join(selected, 'presets.yaml'), 'default:\n  packages: ["@example/selected"]\n');
    const environment = { PO_HOME: selected };
    expect(
      (await readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: environment }))
        .default?.packages,
    ).toEqual(['@example/selected']);
    expect(
      (await readPresetsConfigLenient(testFs, root, ioContext, { path, homeDirectory: home, environment: environment }))
        .config.default?.packages,
    ).toEqual(['@example/selected']);
    fs.writeFileSync(path.join(selected, 'presets.yaml'), 'marker: selected\n');
    expect(
      (await readPoConfigSourcesAsync(testFs, 'presets.yaml', root, ioContext, home, environment, path))[0]?.document,
    ).toEqual({ marker: 'selected' });
    fs.writeFileSync(path.join(selected, 'org-plugin-activation.json'), '{}');
    await expect(
      readPoConfigSourcesAsync(testFs, 'presets.yaml', root, ioContext, home, environment, path),
    ).rejects.toThrow('Invalid organization activation');
  });

  it('includes computer use only in the effective Desktop default and preserves package configuration', async () => {
    writeRepoModes("default:\n  packages: ['@example/custom']\n");
    const desktop = { PO_DISTRIBUTION: 'desktop' };
    expect(
      (await readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: {} })).default
        ?.packages,
    ).toEqual(['@example/custom']);
    expect(
      (await readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: desktop })).default
        ?.packages,
    ).toEqual(['@example/custom', '@agimon-ai/po-computer-use']);
    expect(fs.readFileSync(path.join(root, '.po', 'presets.yaml'), 'utf8')).toBe(
      "default:\n  packages: ['@example/custom']\n",
    );
    writeRepoModes(
      "default:\n  packages:\n    - name: '@agimon-ai/po-computer-use'\n      config: { marker: retained }\n",
    );
    expect(
      (await readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: desktop })).default
        ?.packages,
    ).toEqual([{ name: '@agimon-ai/po-computer-use', config: { marker: 'retained' } }]);
  });

  it.each(['repository', 'global', 'absolute'] as const)(
    'does not inject a second computer-use package beside a %s local default',
    async (source) => {
      const baseDirectory = source === 'global' ? globalPo : root;
      const packageDirectory = path.join(baseDirectory, 'extensions', 'desktop-control');
      fs.mkdirSync(packageDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({ name: '@agimon-ai/po-computer-use' }),
      );
      const specifier = source === 'absolute' ? packageDirectory : './extensions/desktop-control';
      for (const entry of [specifier, { name: specifier, config: { marker: 'retained' } }]) {
        const contents = `default:\n  packages: [${JSON.stringify(entry)}]\n`;
        if (source === 'global') writeGlobalModes(contents);
        else writeRepoModes(contents);
        expect(
          (
            await readPresetsConfig(testFs, root, ioContext, {
              path,
              homeDirectory: home,
              environment: { PO_DISTRIBUTION: 'desktop' },
            })
          ).default?.packages,
        ).toEqual([entry]);
      }
    },
  );

  it('tolerates missing and malformed local manifests but propagates unexpected discovery failures', async () => {
    const directory = path.join(root, 'local-package');
    writeRepoModes("default:\n  packages: ['./local-package']\n");
    const discover = () =>
      readPresetsConfig(testFs, root, ioContext, {
        path,
        homeDirectory: home,
        environment: { PO_DISTRIBUTION: 'desktop' },
      });
    expect((await discover()).default?.packages).toContain('./local-package');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'package.json'), '{');
    expect((await discover()).default?.packages).toContain('./local-package');
    const failure = new Error('unexpected discovery failure');
    const canonical = testFs.canonicalPath.bind(testFs);
    const lookup = vi
      .spyOn(testFs, 'canonicalPath')
      .mockImplementation((target, context) =>
        target === directory ? Promise.reject(failure) : canonical(target, context),
      );
    try {
      await expect(discover()).rejects.toBe(failure);
    } finally {
      lookup.mockRestore();
    }
  });
  it('recognizes an explicitly selected computer-use export without adding its package again', async () => {
    const specifier = '@agimon-ai/po-computer-use/extensions/server';
    writeRepoModes(`default:\n  packages: ['${specifier}']\n`);
    expect(
      (
        await readPresetsConfig(testFs, root, ioContext, {
          path,
          homeDirectory: home,
          environment: { PO_DISTRIBUTION: 'desktop' },
        })
      ).default?.packages,
    ).toEqual([specifier]);
  });

  it('loads descriptions and resolves layers from rich presets', async () => {
    writeRepoModes(`layers:
  guardrails:
    hookGroups: [guardrails]
  plan: {}
defaultPreset: copilot
preset:
  copilot:
    description: General-purpose coding assistance.
    layers: [guardrails, plan]
`);
    const config = await load();
    const resolved = resolveLayers(config, 'copilot');
    expect(config.defaultPreset).toBe('copilot');
    expect(config.preset.copilot?.description).toBe('General-purpose coding assistance.');
    expect(resolved).toEqual(['guardrails', 'plan']);
    expect(resolved).not.toBe(config.preset.copilot?.layers);
  });

  it('normalizes legacy layer arrays with a generated description', async () => {
    writeRepoModes('layers:\n  guardrails: {}\npreset:\n  copilot: [guardrails]\n');

    expect((await load()).preset.copilot).toEqual({
      description: 'Uses layers: guardrails.',
      layers: ['guardrails'],
    });
  });

  it('does not synthesize a default package bundle when no source declares one', async () => {
    writeRepoModes('preset:\n  copilot: []\n');

    expect((await load()).default).toBeUndefined();
  });

  it('inherits the global default package bundle and lets the repository replace it whole', async () => {
    writeGlobalModes(`default:
  packages:
    - '@scope/global'
    - name: '@agimon-ai/po-team'
      optional: true
      config:
        models: [global]
preset:
  copilot: []
`);

    const inherited = await load();
    expect(inherited.default).toEqual({
      packages: [
        '@scope/global',
        {
          name: '@agimon-ai/po-team',
          optional: true,
          config: { models: ['global'] },
        },
      ],
      baseDirectory: globalPo,
      filePath: path.join(globalPo, 'presets.yaml'),
    });
    expect(resolvePackageConfigurations(inherited, [], '@agimon-ai/po-team')).toEqual([
      {
        layer: 'default',
        specifier: '@agimon-ai/po-team',
        config: { models: ['global'] },
        baseDirectory: globalPo,
        filePath: path.join(globalPo, 'presets.yaml'),
      },
    ]);

    writeRepoModes(`default:
  packages:
    - name: '@agimon-ai/po-team/extensions/server'
      config:
        models: [repository]
`);

    const replaced = await load();
    expect(replaced.default).toEqual({
      packages: [
        {
          name: '@agimon-ai/po-team/extensions/server',
          config: { models: ['repository'] },
        },
      ],
      baseDirectory: root,
      filePath: path.join(root, '.po', 'presets.yaml'),
    });
    expect(resolvePackageConfigurations(replaced, [], '@agimon-ai/po-team')).toEqual([
      {
        layer: 'default',
        specifier: '@agimon-ai/po-team/extensions/server',
        config: { models: ['repository'] },
        baseDirectory: root,
        filePath: path.join(root, '.po', 'presets.yaml'),
      },
    ]);
  });

  it('lets an explicit empty repository default replace inherited packages', async () => {
    writeGlobalModes("default:\n  packages: ['@scope/global']\npreset:\n  copilot: []\n");
    writeRepoModes('default:\n  packages: []\n');

    expect((await load()).default).toEqual({
      packages: [],
      baseDirectory: root,
      filePath: path.join(root, '.po', 'presets.yaml'),
    });
  });

  it.each([
    ['a string', "default:\n  packages: ['@agimon-ai/po-loop']\npreset:\n  copilot: []\n"],
    ['a versioned string', "default:\n  packages: ['@agimon-ai/po-loop@0.0.0-alpha.40']\npreset:\n  copilot: []\n"],
    ['a mapping', "default:\n  packages:\n    - name: '@agimon-ai/po-loop'\n\npreset:\n  copilot: []\n"],
    ['a named layer', "layers:\n  loops:\n    packages: ['@agimon-ai/po-loop']\npreset:\n  copilot: [loops]\n"],
  ])('rejects the retired Loop package as %s', async (_name, source) => {
    writeRepoModes(source);

    await expect(load()).rejects.toThrow('Replace it with @agimon-ai/po-calendar');
  });

  it('rejects an unknown layer field', async () => {
    writeRepoModes('layers:\n  loops:\n    packages: []\n    typo: true\npreset:\n  copilot: [loops]\n');

    await expect(load()).rejects.toThrow('Layer "loops" in .po/presets.yaml has unsupported field(s): typo');
  });

  it('keeps look-alike package names', async () => {
    writeRepoModes("default:\n  packages: ['@agimon-ai/po-loopy', '@agimon-ai/po-calendar']\npreset:\n  copilot: []\n");

    expect((await load()).default?.packages).toEqual(['@agimon-ai/po-loopy', '@agimon-ai/po-calendar']);
  });

  it.each([
    ['a non-mapping value', 'default: []', 'must be a mapping with packages'],
    ['missing packages', 'default: {}', 'packages in .po/presets.yaml must be an array'],
    ['extensions', 'default:\n  packages: []\n  extensions: [custom]', 'unsupported field(s): extensions'],
    ['hook groups', 'default:\n  packages: []\n  hookGroups: [custom]', 'unsupported field(s): hookGroups'],
    ['an unknown field', 'default:\n  packages: []\n  typo: true', 'unsupported field(s): typo'],
  ])('rejects a default package bundle with %s', async (_name, source, message) => {
    writeRepoModes(`${source}\npreset:\n  copilot: []\n`);

    await expect(load()).rejects.toThrow(message);
  });

  it('merges home and repository presets by name with repository overrides', async () => {
    writeGlobalModes(`layers:
  home:
    hookGroups: [home]
  shared:
    hookGroups: [global]
defaultPreset: home
preset:
  home:
    description: Home-only mode.
    layers: [home]
  shared:
    description: Global shared mode.
    layers: [shared]
`);
    writeRepoModes(`layers:
  repo:
    hookGroups: [repo]
  shared:
    hookGroups: [repository]
preset:
  repo:
    description: Repository-only mode.
    layers: [repo]
  shared:
    description: Repository shared mode.
    layers: [shared, repo]
`);

    const config = await load();

    expect(config.defaultPreset).toBe('home');
    expect(Object.keys(config.layers)).toEqual(['home', 'shared', 'repo']);
    const globalModesPath = path.join(globalPo, 'presets.yaml');
    const repositoryModesPath = path.join(root, '.po', 'presets.yaml');
    expect(config.layers.home).toMatchObject({
      baseDirectory: globalPo,
      filePath: globalModesPath,
      hookGroups: ['home'],
    });
    expect(config.layers.shared).toMatchObject({
      baseDirectory: root,
      filePath: repositoryModesPath,
      hookGroups: ['repository'],
    });
    expect(config.preset).toEqual({
      home: { description: 'Home-only mode.', layers: ['home'] },
      shared: { description: 'Repository shared mode.', layers: ['shared', 'repo'] },
      repo: { description: 'Repository-only mode.', layers: ['repo'] },
    });
    expect(config.defaultPresetSource).toEqual({
      baseDirectory: globalPo,
      filePath: globalModesPath,
    });
    expect(config.presetSources).toEqual({
      home: { baseDirectory: globalPo, filePath: globalModesPath },
      shared: { baseDirectory: root, filePath: repositoryModesPath },
      repo: { baseDirectory: root, filePath: repositoryModesPath },
    });
  });

  it('applies repository null tombstones only to inherited named layers and presets', async () => {
    writeGlobalModes(`layers:
  keep: {}
  removed: {}
defaultPreset: keep
preset:
  keep: [keep]
  removed: [removed]
`);
    writeRepoModes(`layers:
  removed: null
preset:
  removed: null
`);

    const config = await load();

    expect(Object.keys(config.layers)).toEqual(['keep']);
    expect(Object.keys(config.preset)).toEqual(['keep']);
    expect(config.presetSources).not.toHaveProperty('removed');
    expect(resolveLayers(config, 'keep')).toEqual(['keep']);
  });

  it('validates surviving defaults and references after applying tombstones', async () => {
    writeGlobalModes(`layers:
  removed: {}
defaultPreset: removed
preset:
  removed: [removed]
  surviving: [removed]
`);
    writeRepoModes('layers:\n  removed: null\n');
    await expect(load()).rejects.toThrow('Unknown layer "removed" in preset.removed');

    writeRepoModes('preset:\n  removed: null\n');
    await expect(load()).rejects.toThrow('Unknown default preset "removed"');
  });

  it('falls back to copilot and lets the repository replace a global default', async () => {
    writeGlobalModes('layers: {}\ndefaultPreset: copilot\npreset:\n  copilot: []\n');
    expect((await load()).defaultPreset).toBe('copilot');

    writeRepoModes('defaultPreset: minimal\npreset:\n  minimal: []\n');
    expect((await load()).defaultPreset).toBe('minimal');
  });

  it('uses the compatible copilot fallback when no source declares a default', async () => {
    writeRepoModes('layers: {}\npreset:\n  minimal: []\n');

    expect((await load()).defaultPreset).toBe('copilot');
  });

  it('rejects removed targets, invalid presets, and unknown selections', async () => {
    writeRepoModes('layers:\n  guardrails:\n    targets: [copilot]\npreset:\n  copilot: [guardrails]\n');
    await expect(load()).rejects.toThrow('uses removed field "targets"');

    writeRepoModes('layers: {}\npreset:\n  copilot: [missing]\n');
    await expect(load()).rejects.toThrow('Unknown layer "missing"');
    expect(() =>
      resolveLayers(
        {
          layers: {},
          defaultPreset: 'copilot',
          preset: { copilot: { description: 'Copilot mode.', layers: [] } },
        },
        'missing',
      ),
    ).toThrow('Unknown preset: missing. Known presets: copilot');
  });

  it.each([
    ['blank', '" "', 'must be a non-empty string'],
    ['non-string', '7', 'must be a non-empty string'],
    ['unknown', 'missing', 'Unknown default preset "missing"'],
  ])('rejects a %s configured default preset', async (_name, value, message) => {
    writeRepoModes(`layers: {}\ndefaultPreset: ${value}\npreset:\n  copilot: []\n`);

    await expect(load()).rejects.toThrow(message);
  });

  it.each([
    ['missing description', 'layers: []', '.description must be a non-empty string'],
    ['blank description', 'description: " "\n    layers: []', '.description must be a non-empty string'],
    ['missing layers', 'description: Copilot mode.', 'layers in .po/presets.yaml must be an array'],
    ['invalid layer', 'description: Copilot mode.\n    layers: [7]', 'layers in .po/presets.yaml[0] must be'],
    ['unknown field', 'description: Copilot mode.\n    layers: []\n    typo: true', 'unsupported field(s): typo'],
  ])('rejects a rich preset with %s', async (_name, definition, message) => {
    writeRepoModes(`layers: {}\npreset:\n  copilot:\n    ${definition}\n`);

    await expect(load()).rejects.toThrow(message);
  });

  it('resolves built-ins, local scripts, and packages in layer order', async () => {
    const config: PresetsConfig = {
      layers: {
        development: {
          baseDirectory: root,
          extensions: ['repositoryHooks', './extensions/custom.ts', './extensions/legacy.js'],
          packages: ['required/pi', { name: 'optional/pi', optional: true }, { name: 'absent/pi', optional: true }],
        },
      },
      defaultPreset: 'copilot',
      preset: {},
    };
    const resolvers = {
      ownEntry: vi.fn((name: string) => `/own/${name}`),
      packageEntry: vi.fn((name: string) => `/package/${name}`),
      optionalPackageEntry: vi.fn((name: string) => (name === 'optional/pi' ? `/optional/${name}` : undefined)),
      localEntry: vi.fn(() => undefined),
      localEntries: vi.fn((specifier: string, baseDirectory: string) => [path.resolve(baseDirectory, specifier)]),
    };

    expect(layerEntries(config, 'development', resolvers, path)).toEqual([
      '/own/repositoryHooks',
      path.join(root, 'extensions', 'custom.ts'),
      path.join(root, 'extensions', 'legacy.js'),
      '/package/required/pi',
      '/optional/optional/pi',
    ]);
    expect(resolvers.ownEntry).toHaveBeenCalledOnce();
    expect(resolvers.localEntries).toHaveBeenNthCalledWith(1, './extensions/custom.ts', root);
    expect(resolvers.localEntries).toHaveBeenNthCalledWith(2, './extensions/legacy.js', root);
    expect(() => layerEntries(config, 'missing', resolvers, path)).toThrow('Unknown layer: missing');
  });

  it('legacy hookGroups load inertly', async () => {
    writeRepoModes(`layers:
  guardrails:
    hookGroups: [repository]
    packages: [example]
preset:
  copilot: [guardrails]
`);
    const config = await load();
    expect(config.layers.guardrails?.hookGroups).toEqual(['repository']);
    expect(resolveLayers(config, 'copilot')).toEqual(['guardrails']);
    expect(
      layerEntries(
        config,
        'guardrails',
        {
          ownEntry: () => '/own',
          packageEntry: () => '/example',
          optionalPackageEntry: () => undefined,
          localEntry: () => '/local',
          localEntries: () => [],
        },
        path,
      ),
    ).toEqual(['/example']);
  });

  it('preserves package-owned config and resolves it in layer and package order', async () => {
    writeRepoModes(
      `default:
  packages:
    - name: '@agimon-ai/po-team'
      config:
        models:
          - model: openai/default
            thinking: medium
layers:
  team:
    packages:
      - name: '@agimon-ai/po-team'
        config:
          models:
            - model: " openai/primary "
              thinking: high
          customField: preserved
          nested:
            disabled: null
  economy:
    packages:
      - '@agimon-ai/vibe-lint'
      - name: '@agimon-ai/po-team/extensions/server'
        optional: true
        config:
          models:
            - model: openai/economy
              thinking: minimal
preset:
  copilot: [team, economy]
`,
    );

    const config = await load();
    expect(config.layers.team?.packages?.[0]).toEqual({
      name: '@agimon-ai/po-team',
      config: {
        models: [{ model: ' openai/primary ', thinking: 'high' }],
        customField: 'preserved',
        nested: { disabled: null },
      },
    });
    expect(config.layers.economy?.packages?.[1]).toMatchObject({
      name: '@agimon-ai/po-team/extensions/server',
      optional: true,
    });
    expect(resolvePackageConfigurations(config, resolveLayers(config, 'copilot'), '@agimon-ai/po-team')).toEqual([
      {
        layer: 'default',
        specifier: '@agimon-ai/po-team',
        config: { models: [{ model: 'openai/default', thinking: 'medium' }] },
        baseDirectory: root,
        filePath: path.join(root, '.po', 'presets.yaml'),
      },
      {
        layer: 'team',
        specifier: '@agimon-ai/po-team',
        config: {
          models: [{ model: ' openai/primary ', thinking: 'high' }],
          customField: 'preserved',
          nested: { disabled: null },
        },
        baseDirectory: root,
        filePath: path.join(root, '.po', 'presets.yaml'),
      },
      {
        layer: 'economy',
        specifier: '@agimon-ai/po-team/extensions/server',
        config: { models: [{ model: 'openai/economy', thinking: 'minimal' }] },
        baseDirectory: root,
        filePath: path.join(root, '.po', 'presets.yaml'),
      },
    ]);
  });

  it('accepts an optional package-name resolver without rewriting local specifiers', async () => {
    const specifier = '../../layers/agent/po-team';
    const config: PresetsConfig = {
      layers: {
        team: { baseDirectory: root, packages: [{ name: specifier, config: { marker: 'local' } }] },
      },
      defaultPreset: 'copilot',
      preset: {},
    };
    expect(resolvePackageConfigurations(config, ['team'], '@agimon-ai/po-team')).toEqual([]);
    const asked: Array<[string, string]> = [];
    expect(
      resolvePackageConfigurations(config, ['team'], '@agimon-ai/po-team', (name, baseDirectory) => {
        asked.push([name, baseDirectory]);
        return '@agimon-ai/po-team';
      }),
    ).toEqual([{ layer: 'team', specifier, config: { marker: 'local' }, baseDirectory: root }]);
    expect(asked).toEqual([[specifier, root]]);
  });

  it('rejects ambiguous layer-level config with migration guidance', async () => {
    writeRepoModes(
      'layers:\n  team:\n    packages: ["@agimon-ai/po-team"]\n    config:\n      subagents: {}\npreset:\n  copilot: [team]\n',
    );

    await expect(load()).rejects.toThrow(
      'uses unsupported field "config"; move it under the package entry that owns it',
    );
  });

  it.each([
    ['non-array extensions', 'extensions: invalid', 'extensions in .po/presets.yaml must be an array'],
    ['blank extension', 'extensions: [" "]', 'extensions in .po/presets.yaml[0] must be a non-empty string'],
    ['non-string extension', 'extensions: [7]', 'extensions in .po/presets.yaml[0] must be a non-empty string'],
    ['non-array packages', 'packages: invalid', 'packages in .po/presets.yaml must be an array'],
    ['blank package', 'packages: [" "]', 'package[0] in .po/presets.yaml must be a non-empty string or mapping'],
    ['non-mapping package', 'packages: [7]', 'package[0] in .po/presets.yaml must be a non-empty string or mapping'],
    ['missing package name', 'packages:\n      - optional: true', 'package[0] in .po/presets.yaml.name must be'],
    [
      'invalid optional flag',
      'packages:\n      - name: package\n        optional: yes',
      'package[0] in .po/presets.yaml.optional must be a boolean',
    ],
    [
      'non-mapping package config',
      'packages:\n      - name: package\n        config: invalid',
      'package[0] in .po/presets.yaml.config must be a mapping',
    ],
    [
      'unknown package field',
      'packages:\n      - name: package\n        typo: true',
      'package[0] in .po/presets.yaml has unsupported field(s): typo',
    ],
  ])('rejects %s', async (_name, layerPackages, message) => {
    writeRepoModes(`layers:\n  team:\n    ${layerPackages}\npreset:\n  copilot: [team]\n`);
    await expect(load()).rejects.toThrow(message);
  });

  it('rejects unknown layers and blank package names while resolving package config', async () => {
    const config: PresetsConfig = { layers: {}, defaultPreset: 'copilot', preset: {} };
    expect(() => resolvePackageConfigurations(config, ['missing'], '@agimon-ai/po-team')).toThrow(
      'Unknown layer: missing',
    );
    expect(() => resolvePackageConfigurations(config, [], ' ')).toThrow('Package name must be a non-empty string');
  });

  it('reads the global config when the repository has none', async () => {
    writeGlobalModes('layers:\n  guardrails: {}\npreset:\n  copilot: [guardrails]\n');

    const config = await load();

    expect(resolveLayers(config, 'copilot')).toEqual(['guardrails']);
    expect(config.layers.guardrails?.baseDirectory).toBe(globalPo);
  });

  it('keeps only explicit lint settings when coding replaces a local package', async () => {
    writeGlobalModes(`layers:
  coding:
    packages:
      - name: ../../layers/dev/po-lint
        config: { reviewConcurrency: 9 }
preset:
  copilot: [coding]
`);
    const name = '@agimon-ai/po-lint';
    writeRepoModes(`layers:\n  coding:\n    packages: ['${name}']\n`);
    expect(resolvePackageConfigurations(await load(), ['coding'], name)).toEqual([]);

    const config = {
      reviewModel: 'openai-codex/gpt-6-luna:medium',
      reviewConcurrency: 3,
      reviewTimeoutMs: 120000,
    };
    writeRepoModes(JSON.stringify({ layers: { coding: { packages: [{ name, config }] } } }));
    expect(resolvePackageConfigurations(await load(), ['coding'], name)).toMatchObject([{ config }]);
  });
  it('lets a repository replace a global layer while inheriting the rest', async () => {
    writeGlobalModes(
      'layers:\n  guardrails:\n    hookGroups: [global]\n  extra:\n    hookGroups: [extra]\npreset:\n  copilot: [guardrails, extra]\n',
    );
    writeRepoModes('layers:\n  guardrails:\n    hookGroups: [repo]\n');

    const config = await load();

    // The repository owns guardrails outright; extra and the mode are inherited.
    expect(config.layers.guardrails?.hookGroups).toEqual(['repo']);
    expect(config.layers.guardrails?.baseDirectory).toBe(root);
    expect(config.layers.extra?.baseDirectory).toBe(globalPo);
    expect(resolveLayers(config, 'copilot')).toEqual(['guardrails', 'extra']);
  });

  it('resolves a path-style package against the config that declared it', async () => {
    writeGlobalModes("layers:\n  private:\n    packages: ['./extensions/mine']\npreset:\n  solo: [private]\n");

    const resolvers = {
      ownEntry: vi.fn((name: string) => `/own/${name}`),
      packageEntry: vi.fn((name: string) => `/package/${name}`),
      optionalPackageEntry: vi.fn(() => undefined),
      localEntry: vi.fn((specifier: string, baseDirectory: string) => path.join(baseDirectory, specifier, 'index.mjs')),
    };

    expect(layerEntries(await load(), 'private', resolvers, path)).toEqual([
      path.join(globalPo, './extensions/mine', 'index.mjs'),
    ]);
    // Never handed to npm resolution, so an unpublished name cannot be hijacked.
    expect(resolvers.packageEntry).not.toHaveBeenCalled();
  });

  it('fails a required path-style package that does not resolve, and skips an optional one', async () => {
    writeRepoModes(
      "layers:\n  broken:\n    packages: ['./missing']\n  tolerant:\n    packages:\n      - name: './missing'\n        optional: true\n",
    );
    const resolvers = {
      ownEntry: vi.fn((name: string) => `/own/${name}`),
      packageEntry: vi.fn((name: string) => `/package/${name}`),
      optionalPackageEntry: vi.fn(() => undefined),
      localEntry: vi.fn(() => undefined),
    };
    const config = await load();

    expect(() => layerEntries(config, 'broken', resolvers, path)).toThrow('does not resolve under');
    expect(layerEntries(config, 'tolerant', resolvers, path)).toEqual([]);
  });

  it('fails a path-style extension that does not resolve without treating it as a built-in', async () => {
    writeRepoModes("layers:\n  broken:\n    extensions: ['./missing.ts']\n");
    const resolvers = {
      ownEntry: vi.fn((name: string) => `/own/${name}`),
      packageEntry: vi.fn((name: string) => `/package/${name}`),
      optionalPackageEntry: vi.fn(() => undefined),
      localEntry: vi.fn(() => undefined),
    };

    const broken = await load();
    expect(() => layerEntries(broken, 'broken', resolvers, path)).toThrow(
      'extension "./missing.ts" does not resolve under',
    );
    expect(resolvers.ownEntry).not.toHaveBeenCalled();
  });
});
