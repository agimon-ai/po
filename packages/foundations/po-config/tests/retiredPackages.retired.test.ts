import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readPresetsConfig } from '../src/services/presetConfig';
import { testFs, ioContext } from './testFs';

describe('retired layer packages', () => {
  let root: string;
  let home: string;

  const load = () => readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined });
  const write = (contents: string) => fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), contents);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-retired-packages-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-retired-packages-home-'));
    fs.mkdirSync(path.join(root, '.po'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ['@agimon-ai/po-major-mode', '@agimon-ai/po-major-mode', '@agimon-ai/po-preset'],
    ['@agimon-ai/po-minor-mode', '@agimon-ai/po-minor-mode', '@agimon-ai/po-mode'],
    ['@agimon-ai/po-minor-mode@1.0.0', '@agimon-ai/po-minor-mode', '@agimon-ai/po-mode'],
    ['@agimon-ai/po-vibe-lint', '@agimon-ai/po-vibe-lint', '@agimon-ai/po-lint'],
  ])('names the replacement for %s', async (spec, retired, replacement) => {
    write(`default:\n  packages: ['${spec}']\npreset:\n  copilot: []\n`);

    await expect(load()).rejects.toThrow(`uses the retired ${retired}. Replace it with ${replacement}.`);
  });

  it('names the replacement inside a package mapping', async () => {
    write("layers:\n  old:\n    packages:\n      - name: '@agimon-ai/po-major-mode'\npreset:\n  copilot: [old]\n");

    await expect(load()).rejects.toThrow('Replace it with @agimon-ai/po-preset.');
  });

  it('keeps look-alike package names', async () => {
    write("default:\n  packages: ['@agimon-ai/po-major-modes', '@agimon-ai/po-mode']\npreset:\n  copilot: []\n");

    expect((await load()).default?.packages).toEqual(['@agimon-ai/po-major-modes', '@agimon-ai/po-mode']);
  });
});
