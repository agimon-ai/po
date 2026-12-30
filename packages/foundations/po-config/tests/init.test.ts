import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  PO_CONFIG_TEMPLATES,
  GLOBAL_PO_SEED_FILES,
  globalPoConfigDirectory,
  parsePoConfig,
  REPOSITORY_PO_CONFIG_TEMPLATES,
} from '../src/exports';
import { initializeGlobalPoConfigAsync } from '../src/services/init';
import { initializeRepositoryPoConfigAsync } from '../src/services/init';
import { readPresetsConfig } from '../src/services/presetConfig';
import { testFs, ioContext } from './testFs';

const temporaryRoots: string[] = [];
const PRESETS = ['minimal', 'copilot', 'examples'] as const;
const DEFAULT_LAYER_PACKAGES = {
  calendar: ['@agimon-ai/po-calendar'],
  workflow: '@agimon-ai/po-workflow',
  coding: '@agimon-ai/po-lint',
  team: '@agimon-ai/po-team',
  'ask-user': '@agimon-ai/po-user-feedback',
  task: ['@agimon-ai/po-task', '@agimon-ai/po-routine'],
  sandbox: '@agimon-ai/po-sandbox',
  design: '@agimon-ai/po-style-system',
  llm: ['@agimon-ai/po-model-guidance', '@agimon-ai/po-gateway'],
  'source-control': '@agimon-ai/po-git',
  'image-gen': '@agimon-ai/po-image-gen',
  spreadsheet: '@agimon-ai/po-spreadsheet',
  'web-search': '@agimon-ai/po-web-search',
  browser: '@agimon-ai/po-browse',
  lang: ['@agimon-ai/po-lang-vi', '@agimon-ai/po-lang-zh'],
} as const;
const DEFAULT_DISTRIBUTION_PACKAGES = [
  '@agimon-ai/po-help',
  '@agimon-ai/po-goal',
  '@agimon-ai/po-voice',
  '@agimon-ai/po-runner',
  '@agimon-ai/po-codemode',
  '@agimon-ai/po-read',
  '@agimon-ai/po-grep',
  '@agimon-ai/po-edit',
  '@agimon-ai/po-file-edit',
  '@agimon-ai/po-space',
  '@agimon-ai/po-plan',
  '@agimon-ai/po-computer-use',
  '@agimon-ai/po-log',
  '@agimon-ai/po-mcp',
  '@agimon-ai/po-prompt',
  '@agimon-ai/po-template-advanced',
  '@agimon-ai/po-template-elegant',
  '@agimon-ai/po-template-desktop',
  '@agimon-ai/po-backdrop-bamboo',
] as const;
/** A home host signs its own people in; a repository never installs an issuer. */
const HOME_DISTRIBUTION_PACKAGES = [...DEFAULT_DISTRIBUTION_PACKAGES, '@agimon-ai/po-auth-server'] as const;
const MINIMAL_DEFAULT_LAYERS = ['team', 'task', 'llm', 'workflow', 'calendar'] as const;
const COPILOT_DEFAULT_LAYERS = [
  'coding',
  'team',
  'ask-user',
  'task',
  'sandbox',
  'llm',
  'source-control',
  'design',
  'image-gen',
  'spreadsheet',
  'web-search',
  'browser',
  'workflow',
  'calendar',
  'lang',
] as const;
const COPILOT_DESCRIPTION =
  'General-purpose coding preset with delegation, persistent tasks, supervised commands, and structured user feedback.';
const EXAMPLES_MODE = {
  description: "Base preset for the repository's plugin and workflow examples.",
  layers: ['workflow'],
};
/**
 * Scopes that only resolve inside a private repository. A seeded layer naming
 * one of these is a broken layer for every other consumer, and an unscoped name
 * can resolve to an unrelated package on the public registry.
 */
const PRIVATE_SCOPES = ['@agiflowai/', '@agimonai/'];

type LayerPackage = string | { name: string; optional?: boolean; config?: Record<string, unknown> };
interface PresetsDocument {
  default: { packages: LayerPackage[] };
  layers: Record<string, { packages?: LayerPackage[] }>;
  preset: Record<string, { description: string; layers: string[] }>;
}

function packagesForPreset(source: string, preset: string): string[] {
  const document = parseYaml(source) as PresetsDocument;
  return (document.preset[preset]?.layers ?? []).flatMap((layerName) =>
    (document.layers[layerName]?.packages ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.name)),
  );
}

function temporaryHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-global-init-'));
  temporaryRoots.push(home);
  return home;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.each(['global', 'repository'] as const)(
  'loads lint, and leaves fixed scaffold out, from fresh %s defaults',
  async (scope) => {
    const home = temporaryHome();
    const repo = temporaryHome();
    if (scope === 'global') await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);
    else await initializeRepositoryPoConfigAsync(testFs, repo, ioContext, {}, path);

    // The strict loader also rejects any seed preset that refers to a missing layer.
    const config = await readPresetsConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} });
    expect(config.layers).toHaveProperty('coding');
    expect(config.layers.coding?.packages).toEqual(expect.arrayContaining(['@agimon-ai/po-lint']));
    expect(config.default?.packages).not.toContain('@agimon-ai/po-review');
    expect(config.default?.packages).not.toContain('@agimon-ai/po-lint');
    expect(config.default?.packages).not.toContain('@agimon-ai/po-scaffold');
  },
);

describe('initializeGlobalPoConfig', () => {
  it('starts fresh beside legacy storage, including under force', async () => {
    const home = temporaryHome();
    const repo = temporaryHome();
    const legacyDirectories = [path.join(home, '.pi', '.doom'), path.join(repo, '.doom')];
    for (const directory of legacyDirectories) {
      fs.mkdirSync(directory, { recursive: true });
      for (const fileName of GLOBAL_PO_SEED_FILES) {
        fs.writeFileSync(path.join(directory, fileName), `legacy ${fileName}\n`);
      }
      fs.writeFileSync(path.join(directory, 'sentinel'), 'untouched');
    }

    const global = await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);
    const repository = await initializeRepositoryPoConfigAsync(testFs, repo, ioContext, {}, path);
    expect(global.directory).toBe(path.join(home, '.po'));
    expect(repository.directory).toBe(path.join(repo, '.po'));
    expect(global.created).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(repository.created).toEqual([...GLOBAL_PO_SEED_FILES]);
    for (const fileName of GLOBAL_PO_SEED_FILES) {
      expect(fs.readFileSync(path.join(global.directory, fileName), 'utf8')).toBe(PO_CONFIG_TEMPLATES[fileName]);
      expect(fs.readFileSync(path.join(repository.directory, fileName), 'utf8')).toBe(
        REPOSITORY_PO_CONFIG_TEMPLATES[fileName],
      );
    }
    await initializeGlobalPoConfigAsync(testFs, ioContext, home, { force: true }, path);
    await initializeRepositoryPoConfigAsync(testFs, repo, ioContext, { force: true }, path);
    for (const directory of legacyDirectories) {
      expect(fs.readdirSync(directory).sort()).toEqual([...GLOBAL_PO_SEED_FILES, 'sentinel'].sort());
      for (const fileName of GLOBAL_PO_SEED_FILES) {
        expect(fs.readFileSync(path.join(directory, fileName), 'utf8')).toBe(`legacy ${fileName}\n`);
      }
      expect(fs.existsSync(path.join(global.directory, 'sentinel'))).toBe(false);
      expect(fs.existsSync(path.join(repository.directory, 'sentinel'))).toBe(false);
      expect(fs.readFileSync(path.join(directory, 'sentinel'), 'utf8')).toBe('untouched');
    }
  });
  it('seeds autonomous voice as a commented opt-in example', () => {
    const template = PO_CONFIG_TEMPLATES['config.yaml'];

    expect(template).toContain('#   autoCapture:');
    expect(template).toContain('#     model: provider/model-id');
    expect(template).toContain('#     utteranceIdleMs: 3000');
    expect(template).toContain('#       engine: macos-say');
    expect(parsePoConfig(template, '/config.yaml')).toMatchObject({ projectTrust: 'ask', voice: undefined });
  });

  it('seeds the elegant web template for fresh installs, never as a repository pin', () => {
    expect(parsePoConfig(PO_CONFIG_TEMPLATES['config.yaml'], '/config.yaml')).toMatchObject({
      web: { template: 'po-template-elegant' },
    });
    expect(parsePoConfig(REPOSITORY_PO_CONFIG_TEMPLATES['config.yaml'], '/config.yaml').web).toBeUndefined();
  });

  it('documents how to edit layers, package configuration, and presets', () => {
    const template = PO_CONFIG_TEMPLATES['presets.yaml'];

    expect(template).toContain('# A layer is a reusable named bundle');
    expect(template).toContain("#       - './extensions/local-review.ts'");
    expect(template).toContain("#       - '@scope/review-extension'");
    expect(template).toContain('# A bare extension name selects a Po built-in.');
    expect(template).toContain('# The top-level default bundle loads before every preset.');
    expect(template).toContain('# packages list to customize the distribution defaults.');
    expect(template).toContain("      - name: '@agimon-ai/po-team'");
    expect(template).toContain('        # config:');
    expect(template).toContain('#     - model: openai-codex/gpt-5.6-luna');
    expect(template).toContain('#   excludeTools: [ask_user_question, intercom, subagent]');
    expect(template).toContain('po --preset <name>');
    expect(template).toContain('description: General-purpose coding preset');
    expect(template).toContain('# review:');
    expect(template).toContain('#   description: Focused review preset');
  });

  it('documents how to add and combine domains', () => {
    const template = PO_CONFIG_TEMPLATES['domains.yaml'];

    expect(template).toContain('# Plugins are named once in this catalog');
    expect(template).toContain('# use roots: [plugins] to discover a repository plugin folder');
    expect(template).toContain('plugins:\n  roots: []\n  entries: {}');
    expect(template).toContain('#     source: url');
    expect(template).toContain('#     - name: remote-review');
    expect(template).toContain('#       skills: [typescript]');
    expect(template).toContain('po --domains development');
    expect(template).toContain('#   work: [default, development]');
    expect(parseYaml(template)).toMatchObject({
      defaultDomains: ['default'],
      plugins: { roots: [], entries: {} },
      domains: { default: { description: 'Shared skills and repository MCP only.', plugins: [] } },
    });
  });

  it('offers the domain mcp allowlist as an example that parses when uncommented', () => {
    const template = PO_CONFIG_TEMPLATES['domains.yaml'];
    const lines = template.split('\n');
    const start = lines.findIndex((line) => line.startsWith('  # development:'));
    const end = lines.findIndex((line) => line.includes('proxy: [repository-search]'));

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    // Only the development block is uncommented: the surrounding prose comments
    // are not YAML and would not parse.
    const uncommented = ['domains:', ...lines.slice(start, end + 1).map((line) => line.replace('# ', ''))].join('\n');

    expect(parseYaml(uncommented)).toMatchObject({
      domains: {
        development: {
          sharedSkills: false,
          plugins: ['development', { name: 'remote-review', mcp: true }],
          mcp: { servers: ['code-intel'], proxy: ['repository-search'] },
        },
      },
    });
  });

  it('documents how to discover, override, and select profiles', () => {
    const template = PO_CONFIG_TEMPLATES['profiles.yaml'];

    expect(template).toContain('# Each configured root may itself be a profile');
    expect(template).toContain('# AGENTS.md; discovery never scans recursively.');
    expect(template).toContain('# roots: [agents/acme]');
    expect(template).toContain('#     persona: agents/special/writer');
    expect(template).toContain('#       BRAND: acme');
    expect(template).toContain('# Select one with: po --profile writer');
    expect(parseYaml(template)).toEqual({ profiles: { roots: [], entries: {} } });
  });

  it('creates the canonical four seed files in order with exact bytes', async () => {
    const home = temporaryHome();

    const result = await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);
    const directory = globalPoConfigDirectory(home, undefined, path);

    expect(result).toEqual({
      directory,
      created: [...GLOBAL_PO_SEED_FILES],
      preserved: [],
      replaced: [],
    });
    expect(fs.existsSync(path.join(home, '.pi', 'po'))).toBe(false);
    expect(fs.readdirSync(directory)).toEqual(
      [...GLOBAL_PO_SEED_FILES].sort((left, right) => left.localeCompare(right)),
    );
    for (const fileName of GLOBAL_PO_SEED_FILES) {
      expect(fs.readFileSync(path.join(directory, fileName), 'utf8')).toBe(PO_CONFIG_TEMPLATES[fileName]);
    }
  });

  it.each([PO_CONFIG_TEMPLATES, REPOSITORY_PO_CONFIG_TEMPLATES])(
    'includes every selectable runtime package in the default preset',
    (templates) => {
      const source = templates['presets.yaml'];
      const document = parseYaml(source) as PresetsDocument & { defaultPreset: string };
      const selected = [...document.default.packages, ...packagesForPreset(source, document.defaultPreset)];
      const names = selected.map((entry) => (typeof entry === 'string' ? entry : entry.name));
      const repository = new URL('../../../../', import.meta.url);
      const layerRoot = new URL('layers/', repository);
      const roots = [
        new URL('packages/default/', repository),
        new URL('packages/modes/', repository),
        ...fs.readdirSync(layerRoot).map((layer) => new URL(`${layer}/`, layerRoot)),
      ];
      for (const root of roots) {
        for (const directory of fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
          const manifest = new URL(`${directory.name}/package.json`, root);
          if (!fs.existsSync(manifest)) continue;
          const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
            name: string;
            poServer?: unknown;
            poWeb?: unknown;
            poNative?: unknown;
            pi?: unknown;
          };
          // Packages without a runtime surface are not seeded.
          if (!metadata.poServer && !metadata.poWeb && !metadata.poNative && !metadata.pi) continue;
          // A repository never installs an issuer; only the home preset signs its host's people in.
          if (metadata.name === '@agimon-ai/po-auth-server' && templates === REPOSITORY_PO_CONFIG_TEMPLATES) continue;
          // The iOS simulator pool needs macOS with Xcode, so it is an opt-in layer.
          if (metadata.name === '@agimon-ai/po-ios') continue;
          // HyperFrames Studio runs locally on the host machine, so it is an opt-in layer.
          if (metadata.name === '@agimon-ai/po-video-editor') continue;
          // The web-only 3D template is opt-in for both home and repository presets.
          if (metadata.name === '@agimon-ai/po-template-3d') {
            expect(names).not.toContain(metadata.name);
            continue;
          }
          expect(names, metadata.name).toContain(metadata.name);
        }
      }
    },
  );

  it('seeds only configurable public layer packages', () => {
    const source = PO_CONFIG_TEMPLATES['presets.yaml'];
    const document = parseYaml(source) as PresetsDocument;

    expect(document.default.packages).toEqual(HOME_DISTRIBUTION_PACKAGES);
    expect(Object.keys(document.layers)).toEqual(Object.keys(DEFAULT_LAYER_PACKAGES));
    for (const [layer, packageName] of Object.entries(DEFAULT_LAYER_PACKAGES)) {
      const packages = document.layers[layer]?.packages;
      expect(
        packages?.map((entry) => (typeof entry === 'string' ? entry : entry.name)),
        layer,
      ).toEqual(typeof packageName === 'string' ? [packageName] : packageName);
    }
    expect(document.preset).toEqual({
      minimal: {
        description: 'Lean preset with Team delegation and persistent tasks.',
        layers: MINIMAL_DEFAULT_LAYERS,
      },
      copilot: {
        description: COPILOT_DESCRIPTION,
        layers: COPILOT_DEFAULT_LAYERS,
      },
      examples: EXAMPLES_MODE,
    });
    expect(parseYaml(source)).toMatchObject({ defaultPreset: 'copilot' });
    for (const preset of PRESETS) {
      const packages = [...document.default.packages, ...packagesForPreset(source, preset)].map((entry) =>
        typeof entry === 'string' ? entry : entry.name,
      );
      expect(packages.length, preset).toBeGreaterThan(0);
      for (const name of packages) {
        // A seeded layer has to resolve for whoever ran `po init`.
        expect(
          PRIVATE_SCOPES.some((scope) => name.startsWith(scope)),
          name,
        ).toBe(false);
        expect(name.startsWith('@'), name).toBe(true);
      }
    }
  });

  it('preserves existing files and fills only missing files', async () => {
    const home = temporaryHome();
    const directory = globalPoConfigDirectory(home, undefined, path);
    fs.mkdirSync(directory, { recursive: true });
    const existingPath = path.join(directory, 'config.yaml');
    const existingContent = 'projectTrust: never\n';
    fs.writeFileSync(existingPath, existingContent, { mode: 0o640 });
    const existingMode = fs.statSync(existingPath).mode & 0o777;

    const first = await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);
    const second = await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);

    expect(first.created).toEqual([...GLOBAL_PO_SEED_FILES].slice(1));
    expect(first.preserved).toEqual(['config.yaml']);
    expect(second.created).toEqual([]);
    expect(second.preserved).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(fs.readFileSync(existingPath, 'utf8')).toBe(existingContent);
    expect(fs.statSync(existingPath).mode & 0o777).toBe(existingMode);
    expect(fs.readdirSync(directory).some((fileName) => fileName.endsWith('.tmp'))).toBe(false);
  });

  it('overwrites existing seed files only when forced', async () => {
    const home = temporaryHome();
    const directory = globalPoConfigDirectory(home, undefined, path);
    fs.mkdirSync(directory, { recursive: true });
    const existingPath = path.join(directory, 'config.yaml');
    fs.writeFileSync(existingPath, 'projectTrust: never\n');

    const forced = await initializeGlobalPoConfigAsync(testFs, ioContext, home, { force: true }, path);

    expect(forced.replaced).toEqual(['config.yaml']);
    expect(forced.created).toEqual([...GLOBAL_PO_SEED_FILES].slice(1));
    expect(forced.preserved).toEqual([]);
    expect(fs.readFileSync(existingPath, 'utf8')).toBe(PO_CONFIG_TEMPLATES['config.yaml']);
    expect(fs.statSync(existingPath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(directory).some((fileName) => fileName.endsWith('.tmp'))).toBe(false);
  });

  it('rejects non-file target collisions and cleans temporary files', async () => {
    const home = temporaryHome();
    const directory = globalPoConfigDirectory(home, undefined, path);
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(directory, 'presets.yaml'));

    await expect(initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path)).rejects.toThrow('not file-like');
    expect(fs.readdirSync(directory)).toEqual(['config.yaml', 'presets.yaml']);
  });

  it('cleans temporary files when publication fails while writing', async () => {
    const home = temporaryHome();
    const directory = globalPoConfigDirectory(home, undefined, path);
    fs.mkdirSync(directory, { recursive: true });
    const writeFile = vi.spyOn(testFs, 'writeFile').mockImplementationOnce(() => {
      throw new Error('simulated write failure');
    });

    await expect(initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path)).rejects.toThrow(
      'simulated write failure',
    );
    writeFile.mockRestore();
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('keeps existing directory modes unchanged and creates private entries on POSIX', async () => {
    if (process.platform === 'win32') return;
    const home = temporaryHome();
    const piDirectory = home;
    const poDirectory = path.join(piDirectory, '.po');
    fs.mkdirSync(poDirectory, { recursive: true, mode: 0o755 });
    fs.chmodSync(piDirectory, 0o751);
    fs.chmodSync(poDirectory, 0o753);
    const piMode = fs.statSync(piDirectory).mode & 0o777;
    const poMode = fs.statSync(poDirectory).mode & 0o777;

    await initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path);

    expect(fs.statSync(piDirectory).mode & 0o777).toBe(piMode);
    expect(fs.statSync(poDirectory).mode & 0o777).toBe(poMode);
    for (const fileName of GLOBAL_PO_SEED_FILES) {
      expect(fs.statSync(path.join(poDirectory, fileName)).mode & 0o777).toBe(0o600);
    }
  });

  it('rejects symlinked config directories', async () => {
    if (process.platform === 'win32') return;
    const home = temporaryHome();
    const outside = temporaryHome();
    fs.symlinkSync(outside, path.join(home, '.po'), 'dir');

    await expect(initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path)).rejects.toThrow(
      'symlinked directory',
    );
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('initializeRepositoryPoConfig', () => {
  it('creates standalone repository seed files without creating .pi', async () => {
    const repositoryRoot = temporaryHome();
    const directory = path.join(repositoryRoot, '.po');

    expect(await initializeRepositoryPoConfigAsync(testFs, repositoryRoot, ioContext, {}, path)).toEqual({
      directory,
      created: [...GLOBAL_PO_SEED_FILES],
      preserved: [],
      replaced: [],
    });
    expect(fs.existsSync(path.join(repositoryRoot, '.pi'))).toBe(false);
    for (const fileName of GLOBAL_PO_SEED_FILES) {
      expect(fs.readFileSync(path.join(directory, fileName), 'utf8')).toBe(REPOSITORY_PO_CONFIG_TEMPLATES[fileName]);
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(directory, fileName)).mode & 0o777).toBe(0o644);
      }
    }
    expect(parseYaml(REPOSITORY_PO_CONFIG_TEMPLATES['presets.yaml'])).toMatchObject({
      default: { packages: DEFAULT_DISTRIBUTION_PACKAGES },
      defaultPreset: 'copilot',
      layers: Object.fromEntries(
        Object.entries(DEFAULT_LAYER_PACKAGES).map(([layer, packageName]) => [
          layer,
          { packages: layer === 'team' ? [{ name: packageName }] : [packageName].flat() },
        ]),
      ),
      preset: {
        minimal: {
          layers: MINIMAL_DEFAULT_LAYERS,
        },
        copilot: {
          description: COPILOT_DESCRIPTION,
          layers: COPILOT_DEFAULT_LAYERS,
        },
        examples: EXAMPLES_MODE,
      },
    });
  });

  it('preserves repository edits unless force is explicit', async () => {
    const repositoryRoot = temporaryHome();
    const configPath = path.join(repositoryRoot, '.po', 'config.yaml');
    await initializeRepositoryPoConfigAsync(testFs, repositoryRoot, ioContext, {}, path);
    fs.writeFileSync(configPath, 'projectTrust: never\n');

    const preserved = await initializeRepositoryPoConfigAsync(testFs, repositoryRoot, ioContext, {}, path);
    expect(preserved.preserved).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('projectTrust: never\n');

    const forced = await initializeRepositoryPoConfigAsync(testFs, repositoryRoot, ioContext, { force: true }, path);
    expect(forced.replaced).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(REPOSITORY_PO_CONFIG_TEMPLATES['config.yaml']);
  });
});
