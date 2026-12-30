import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import * as assembler from '../../src/builders/cli/extensionAssembler';
import { rootCompositions, UNSELECTED_LAYERS_PRESET } from '../../src/builders/cli/sessionComposition';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const configMocks = vi.hoisted(() => ({
  readPresetsConfig: vi.fn(async () => ({
    layers: {
      team: {
        baseDirectory: '/session-composition-fixture',
        packages: ['@agimon-ai/po-team'],
      },
      'ask-user': {
        baseDirectory: '/session-composition-fixture',
        packages: ['@agimon-ai/po-user-feedback'],
      },
      task: {
        baseDirectory: '/session-composition-fixture',
        packages: ['@agimon-ai/po-task', '@agimon-ai/po-routine'],
      },
    },
    defaultPreset: 'copilot',
    preset: {
      minimal: { description: 'Minimal session fixture.', layers: ['team', 'task'] },
      copilot: { description: 'Copilot session fixture.', layers: ['team', 'ask-user', 'task'] },
    },
  })),
}));

vi.mock('@agimon-ai/po-config/presets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/presets')>()),
  readPresetsConfig: configMocks.readPresetsConfig,
}));

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
let consumerRoot: string;

beforeAll(() => {
  consumerRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-composition-')));
  installPoFixturePackages(consumerRoot);
  for (const [name, directory] of [
    ['po-team', 'layers/agent/po-team'],
    ['po-user-feedback', 'layers/agent/po-user-feedback'],
    ['po-task', 'layers/agent/po-task'],
    ['po-routine', 'layers/agent/po-routine'],
  ]) {
    fs.cpSync(path.join(REPO_ROOT, directory!), path.join(consumerRoot, 'node_modules/@agimon-ai', name!), {
      recursive: true,
      filter: (file) => path.basename(file) !== 'node_modules',
    });
  }
}, 60_000);

async function compositions(overrides: { homeDirectory?: string; environment?: NodeJS.ProcessEnv } = {}) {
  const all = await rootCompositions({
    root: consumerRoot,
    homeDirectory: overrides.homeDirectory ?? '/session-home',
    environment: overrides.environment ?? { PO_SESSION_FIXTURE: '1' },
  });
  const byMode = (name: string) => {
    const found = all.find((composition) => composition.preset?.name === name);
    if (!found) throw new Error(`Missing composition for ${name}`);
    return found;
  };
  return { all, byMode };
}

afterAll(() => {
  fs.rmSync(consumerRoot, { recursive: true, force: true });
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  configMocks.readPresetsConfig.mockClear();
});

describe('rootCompositions', () => {
  it('resolves shared packages once per pass without merging preset occurrences', async () => {
    const resolvers = assembler.createLayerResolvers(consumerRoot, {});
    const entries = vi.spyOn(resolvers, 'packageEntries');
    vi.spyOn(assembler, 'createLayerResolvers').mockReturnValue(resolvers);
    const { byMode } = await compositions();
    expect(entries).toHaveBeenCalledTimes(4);
    const task = (mode: string) => byMode(mode).selections.find(({ layer }) => layer === 'task');
    expect(task('minimal')?.layerIndex).toBe(1);
    expect(task('copilot')?.layerIndex).toBe(2);
    const next = await compositions();
    expect(entries).toHaveBeenCalledTimes(8);
    expect(next.byMode('minimal')).toEqual(byMode('minimal'));
  });

  it('composes a different plan for a different preset and layer selection', async () => {
    const { all, byMode } = await compositions();
    const copilot = byMode('copilot');
    const minimal = byMode('minimal');

    expect(all).toHaveLength(2);
    expect(copilot.fingerprint).not.toBe(minimal.fingerprint);
    expect(copilot.packageEntries).not.toEqual(minimal.packageEntries);
    expect(copilot.selections.find((selection) => selection.selector === '@agimon-ai/po-user-feedback')?.path).toMatch(
      /po-user-feedback.*dist[/\\]extensions[/\\]server\.mjs$/,
    );
    expect(minimal.selections.map(({ selector }) => selector)).toEqual(
      expect.arrayContaining(['@agimon-ai/po-task', '@agimon-ai/po-routine']),
    );
    expect(minimal.layers.map((layer) => layer.name)).toEqual(['team', 'task']);
  });

  it('loads config from the session root, home and environment rather than the process', async () => {
    const cwd = vi.spyOn(process, 'cwd');
    const environment = { PO_SESSION_FIXTURE: 'session-only' };

    await compositions({ homeDirectory: '/elsewhere', environment });

    expect(configMocks.readPresetsConfig).toHaveBeenCalledWith(
      expect.any(Object),
      consumerRoot,
      expect.any(Object),
      expect.objectContaining({ homeDirectory: '/elsewhere', environment: environment, path: expect.any(Object) }),
    );
    expect(cwd).not.toHaveBeenCalled();
  });

  it('selects only the fixed host packages in Safe Mode, keeping every preset and layer name', async () => {
    const broken = ['./missing-extension.ts'];
    const config = await configMocks.readPresetsConfig();
    const declared = {
      ...config,
      default: { baseDirectory: consumerRoot, packages: ['@agimon-ai/po-team'] },
      layers: { ...config.layers, task: { ...config.layers.task, extensions: broken } },
    };
    const before = structuredClone(declared);
    configMocks.readPresetsConfig.mockResolvedValue(declared);
    try {
      const input = { root: consumerRoot, homeDirectory: '/session-home', environment: {} };
      await expect(rootCompositions(input)).rejects.toThrow('missing-extension');
      const safe = await rootCompositions({ ...input, safeMode: true });

      expect(safe.map((composition) => composition.preset?.name)).toEqual(['minimal', 'copilot']);
      expect(safe[0]!.layers.map((layer) => layer.name)).toEqual(['team', 'task']);
      for (const composition of safe) {
        expect(composition.selections).toEqual([]);
        expect(composition.packageEntries.some((entry) => entry.includes('po-approval'))).toBe(true);
        expect(composition.packageEntries.some((entry) => /po-(team|task|routine|user-feedback)/u.test(entry))).toBe(
          false,
        );
      }
      expect(declared).toEqual(before);
    } finally {
      configMocks.readPresetsConfig.mockResolvedValue(config);
    }
  });

  it('prepares the declared layers no preset selects under one non-selectable composition', async () => {
    const config = await configMocks.readPresetsConfig();
    configMocks.readPresetsConfig.mockResolvedValueOnce({
      ...config,
      preset: { ...config.preset, copilot: { ...config.preset.copilot, layers: ['team', 'task'] } },
    });
    const all = await rootCompositions({ root: consumerRoot, homeDirectory: '/session-home', environment: {} });
    const unselected = all.filter((composition) => composition.preset?.name === UNSELECTED_LAYERS_PRESET);

    expect(all).toHaveLength(3);
    expect(unselected.map((composition) => composition.layers.map((layer) => layer.name))).toEqual([['ask-user']]);
  });
});
