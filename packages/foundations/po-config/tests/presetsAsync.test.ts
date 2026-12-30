import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { readPresetsConfig, readPresetsConfigLenient, readPackageConfigurations } from '../src/exports/presets';
import { testFs, ioContext } from './testFs';

/** The FileSystem readers must agree with the workspace-independent readers on every fixture. */

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function workspace(): { repo: string; home: string; fs: FileSystem } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-modes-async-')));
  temporaries.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  return { repo, home, fs: createNodePlatform().env(root) };
}

async function settle<T>(run: () => T | Promise<T>): Promise<{ value?: T; error?: string }> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

const RICH_GLOBAL = `default:
  packages: ['@example/global']
layers:
  shared:
    extensions: [./extensions/shared]
    hookGroups: [lint]
  dropped:
    packages: [pkg-a]
defaultPreset: builder
preset:
  builder:
    description: Build.
    layers: [shared]
  legacy: [shared]
`;

const RICH_REPO = `layers:
  dropped: null
  local:
    packages:
      - ./packages/local
      - name: '@example/configured'
        optional: true
        config: { level: 2 }
preset:
  legacy: null
  reviewer:
    description: Review.
    layers: [shared, local]
`;

const DESKTOP_PACKAGE = './extensions/desktop-control';

const fixtures: Array<{ name: string; global?: string; repo?: string; environment?: NodeJS.ProcessEnv }> = [
  { name: 'empty' },
  { name: 'layered with tombstones', global: RICH_GLOBAL, repo: RICH_REPO },
  {
    name: 'desktop bare default',
    repo: "default:\n  packages: ['@example/custom']\n",
    environment: { PO_DISTRIBUTION: 'desktop' },
  },
  {
    name: 'desktop computer-use export',
    repo: "default:\n  packages: ['@agimon-ai/po-computer-use/extensions/server']\n",
    environment: { PO_DISTRIBUTION: 'desktop' },
  },
  {
    name: 'desktop local package named computer use',
    repo: `default:\n  packages: ['${DESKTOP_PACKAGE}']\n`,
    environment: { PO_DISTRIBUTION: 'desktop' },
  },
  {
    name: 'desktop global local package',
    global: `default:\n  packages: [{ name: '${DESKTOP_PACKAGE}', config: { marker: kept } }]\n`,
    environment: { PO_DISTRIBUTION: 'desktop' },
  },
  {
    name: 'desktop local package with another name',
    repo: "default:\n  packages: ['./packages/local']\n",
    environment: { PO_DISTRIBUTION: 'desktop' },
  },
  { name: 'unknown layer', repo: 'preset:\n  a:\n    description: A.\n    layers: [missing]\n' },
  { name: 'unknown default', repo: 'defaultPreset: nope\n' },
  { name: 'removed targets', repo: 'layers:\n  x:\n    targets: [a]\n' },
  {
    name: 'unknown field',
    repo: 'layers: {}\npreset:\n  copilot:\n    description: C.\n    layers: []\n    typo: true\n',
  },
];

function arrange(repo: string, home: string, fixture: (typeof fixtures)[number]): void {
  for (const base of [repo, path.join(home, '.po')]) {
    const desktop = path.join(base, 'extensions', 'desktop-control');
    fs.mkdirSync(desktop, { recursive: true });
    fs.writeFileSync(path.join(desktop, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-computer-use' }));
  }
  fs.mkdirSync(path.join(repo, 'packages', 'local'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'local', 'package.json'), JSON.stringify({ name: '@example/local' }));
  if (fixture.global) fs.writeFileSync(path.join(home, '.po', 'presets.yaml'), fixture.global);
  if (fixture.repo) fs.writeFileSync(path.join(repo, '.po', 'presets.yaml'), fixture.repo);
}

describe('async preset readers', () => {
  it.each(fixtures)('match the workspace-independent readers: $name', async (fixture) => {
    const { repo, home, fs: env } = workspace();
    arrange(repo, home, fixture);
    const environment = fixture.environment ?? {};
    const options = { path, homeDirectory: home, environment };

    expect(await settle(() => readPresetsConfig(env, repo, context, options))).toEqual(
      await settle(() =>
        readPresetsConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
      ),
    );
    expect(await settle(() => readPresetsConfigLenient(env, repo, context, options))).toEqual(
      await settle(() =>
        readPresetsConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
      ),
    );
  });

  it('matches local package names with their declaring bases and preserves source and selection order', async () => {
    const { repo, home, fs: env } = workspace();
    const specifier = './packages/local';
    arrange(repo, home, {
      name: 'package configuration',
      global: `default:
  packages:
    - name: '${specifier}'
      config: { marker: default }
layers:
  shared:
    packages:
      - name: '${specifier}'
        config: { marker: shared }
`,
      repo: `layers:
  team:
    packages:
      - name: '${specifier}'
        config: { marker: other-package }
      - name: '../layers/agent/po-team'
        config: { marker: local-team }
      - name: '@agimon-ai/po-team/extensions/server'
        config: { marker: npm-subpath }
      - name: '@agimon-ai/po-teammate'
        config: { marker: other-npm-package }
  unselected:
    packages:
      - name: '../layers/agent/po-team'
        config: { marker: unselected }
`,
    });
    for (const directory of [
      path.join(home, '.po', 'packages', 'local'),
      path.join(repo, '..', 'layers', 'agent', 'po-team'),
    ]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-team' }));
    }
    const modes = await readPresetsConfig(env, repo, context, { path, homeDirectory: home, environment: {} });
    expect(
      await readPackageConfigurations(env, modes, ['team', 'shared'], '@agimon-ai/po-team', context, path),
    ).toEqual([
      {
        layer: 'default',
        specifier,
        config: { marker: 'default' },
        baseDirectory: path.join(home, '.po'),
        filePath: path.join(home, '.po', 'presets.yaml'),
      },
      {
        layer: 'team',
        specifier: '../layers/agent/po-team',
        config: { marker: 'local-team' },
        baseDirectory: repo,
        filePath: path.join(repo, '.po', 'presets.yaml'),
      },
      {
        layer: 'team',
        specifier: '@agimon-ai/po-team/extensions/server',
        config: { marker: 'npm-subpath' },
        baseDirectory: repo,
        filePath: path.join(repo, '.po', 'presets.yaml'),
      },
      {
        layer: 'shared',
        specifier,
        config: { marker: 'shared' },
        baseDirectory: path.join(home, '.po'),
        filePath: path.join(home, '.po', 'presets.yaml'),
      },
    ]);
    expect(modes.layers.team?.packages?.[1]).toEqual({
      name: '../layers/agent/po-team',
      config: { marker: 'local-team' },
    });
  });

  it.each([
    ['missing package', undefined],
    ['malformed manifest', '{'],
    ['nameless manifest', '{}'],
    ['blank manifest name', '{"name":" "}'],
  ])('does not match a local package with a %s', async (_name, manifest) => {
    const { repo, home, fs: env } = workspace();
    fs.writeFileSync(
      path.join(repo, '.po', 'presets.yaml'),
      'layers:\n  team:\n    packages:\n      - name: ./local-team\n        config: { marker: ignored }\n',
    );
    if (manifest !== undefined) {
      fs.mkdirSync(path.join(repo, 'local-team'));
      fs.writeFileSync(path.join(repo, 'local-team', 'package.json'), manifest);
    }
    const modes = await readPresetsConfig(env, repo, context, { path, homeDirectory: home, environment: {} });
    expect(await readPackageConfigurations(env, modes, ['team'], '@agimon-ai/po-team', context, path)).toEqual([]);
    await expect(
      readPackageConfigurations(env, modes, ['missing'], '@agimon-ai/po-team', context, path),
    ).rejects.toThrow('Unknown layer: missing');
    await expect(readPackageConfigurations(env, modes, [], ' ', context, path)).rejects.toThrow(
      'Package name must be a non-empty string',
    );
  });

  it('asks an injected resolver instead of the disk, so the edge can pass a precomputed composition', async () => {
    const { repo, home, fs: env } = workspace();
    fs.writeFileSync(path.join(repo, '.po', 'presets.yaml'), "default:\n  packages: ['./not-on-disk']\n");
    const asked: Array<[string, string]> = [];
    const config = await readPresetsConfig(env, repo, context, {
      path,
      homeDirectory: home,
      environment: { PO_DISTRIBUTION: 'desktop' },
      resolvePackageName: (specifier, baseDirectory) => {
        asked.push([specifier, baseDirectory]);
        return '@agimon-ai/po-computer-use';
      },
    });
    expect(asked).toEqual([['./not-on-disk', repo]]);
    expect(config.default?.packages).toEqual(['./not-on-disk']);
  });
});
