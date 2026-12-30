import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readPresetsConfig } from '../src/services/presetConfig';
import { readPresetsConfigLenient } from '../src/services/presetConfig';
import { testFs, ioContext } from './testFs';

describe('loadPresetsConfigLenient', () => {
  let root: string;
  /** Isolated home, so a developer's own ~/.po never reaches these tests. */
  let home: string;

  function writeRepoModes(contents: string): void {
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), contents);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-modes-lenient-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-modes-lenient-home-'));
    fs.mkdirSync(path.join(root, '.po'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const UNKNOWN_FIELD_MODES =
    'layers: {}\npreset:\n  copilot:\n    description: Copilot mode.\n    layers: []\n    typo: true\n';

  it('still throws on an unknown field through the strict loader', async () => {
    writeRepoModes(UNKNOWN_FIELD_MODES);

    await expect(
      readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined }),
    ).rejects.toThrow(/unsupported field\(s\): typo/);
  });

  it('collects the unknown field and still resolves the preset', async () => {
    writeRepoModes(UNKNOWN_FIELD_MODES);

    const { config, diagnostics } = await readPresetsConfigLenient(testFs, root, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.path).toBe('typo');
    expect(diagnostics[0]?.filePath).toBe(path.join('.po', 'presets.yaml'));
    expect(config.preset.copilot?.description).toBe('Copilot mode.');
  });

  it('reports nothing for a clean file', async () => {
    writeRepoModes('layers: {}\npreset:\n  copilot: []\n');

    expect(
      (await readPresetsConfigLenient(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined }))
        .diagnostics,
    ).toEqual([]);
  });

  // Unknown keys only. A malformed value is still a real fault.
  it('still throws on an invalid value for a known key', async () => {
    writeRepoModes('layers: {}\npreset:\n  copilot:\n    description: " "\n    layers: []\n');

    await expect(
      readPresetsConfigLenient(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined }),
    ).rejects.toThrow(/description must be a non-empty string/);
  });

  it('leaves the strict loader unaffected afterwards', async () => {
    writeRepoModes(UNKNOWN_FIELD_MODES);
    await readPresetsConfigLenient(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined });

    await expect(
      readPresetsConfig(testFs, root, ioContext, { path, homeDirectory: home, environment: undefined }),
    ).rejects.toThrow(/unsupported field\(s\): typo/);
  });
});
