import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { readPresetsConfig, readPresetsConfigLenient } from '../src/exports/presets';
import { readPoConfig } from '../src/services/config';
import { testFs, ioContext } from './testFs';

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-presets-retired-')));
  temporaries.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  return { repo, home, env: createNodePlatform().env(root) };
}

const PRESETS = 'preset:\n  copilot: []\n';
const renamed = (file: string) => `${file} was renamed to presets.yaml. Rename the file and its keys`;

describe('retired presets configuration', () => {
  it.each(['home', 'repo'] as const)('refuses a leftover modes.yaml in %s, even beside presets.yaml', async (where) => {
    const { repo, home, env } = workspace();
    const directory = where === 'home' ? path.join(home, '.po') : path.join(repo, '.po');
    const legacy = path.join(directory, 'modes.yaml');
    fs.writeFileSync(legacy, 'majorMode:\n  copilot: []\n');
    fs.writeFileSync(path.join(directory, 'presets.yaml'), PRESETS);
    const options = { path, homeDirectory: home, environment: {} };

    await expect(
      readPresetsConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} }),
    ).rejects.toThrow(renamed(legacy));
    await expect(
      readPresetsConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} }),
    ).rejects.toThrow(renamed(legacy));
    await expect(readPresetsConfig(env, repo, context, options)).rejects.toThrow(renamed(legacy));
    await expect(readPresetsConfigLenient(env, repo, context, options)).rejects.toThrow(renamed(legacy));
  });

  it.each([['majorMode:\n  copilot: []\n'], ['defaultMajorMode: copilot\npreset:\n  copilot: []\n']])(
    'refuses the old top-level keys in presets.yaml: %j',
    async (source) => {
      const { repo, home } = workspace();
      const file = path.join(repo, '.po', 'presets.yaml');
      fs.writeFileSync(file, source);
      const message = `${file}: majorMode was renamed to preset (defaultMajorMode to defaultPreset).`;

      await expect(
        readPresetsConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} }),
      ).rejects.toThrow(message);
      await expect(
        readPresetsConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} }),
      ).rejects.toThrow(message);
    },
  );

  it('refuses selection.majorMode in config.yaml', async () => {
    const { repo, home } = workspace();
    const file = path.join(repo, '.po', 'config.yaml');
    fs.writeFileSync(file, 'selection:\n  majorMode: copilot\n');

    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      `Po config at ${file}: selection.majorMode was renamed to selection.preset.`,
    );
  });
});
