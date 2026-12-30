import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_IMAGE_MAX_DIMENSION,
  MIN_IMAGE_MAX_DIMENSION,
  parsePiImageSettings,
  piImageSettingsPath,
  readPiImageSettings,
  savePiImageSettingsAsync,
} from '../src/exports/piConfig';
import { testFs, ioContext } from './testFs';

let home: string;

function writeSettings(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readSettings(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-image-settings-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('pi image settings', () => {
  it('treats an absent images block as Pi does: resizing on, at Pi is own cap', () => {
    expect(parsePiImageSettings({})).toEqual({ autoResize: true, maxDimension: DEFAULT_IMAGE_MAX_DIMENSION });
  });

  it('ignores values a hand-written file can hold but the resize pass cannot use', () => {
    expect(parsePiImageSettings({ images: { autoResize: 'no', maxDimension: 'big' } })).toEqual({
      autoResize: true,
      maxDimension: DEFAULT_IMAGE_MAX_DIMENSION,
    });
    expect(parsePiImageSettings({ images: null })).toEqual({
      autoResize: true,
      maxDimension: DEFAULT_IMAGE_MAX_DIMENSION,
    });
  });

  it('clamps a cap Pi would undo, and one that would leave nothing readable', () => {
    expect(parsePiImageSettings({ images: { maxDimension: 8000 } }).maxDimension).toBe(DEFAULT_IMAGE_MAX_DIMENSION);
    expect(parsePiImageSettings({ images: { maxDimension: 4 } }).maxDimension).toBe(MIN_IMAGE_MAX_DIMENSION);
  });

  it('reads the canonical user file over the legacy one', async () => {
    writeSettings(path.join(home, '.pi', 'settings.json'), { images: { autoResize: false, maxDimension: 800 } });
    writeSettings(piImageSettingsPath(home, path), { images: { maxDimension: 1200 } });

    expect(await readPiImageSettings(testFs, ioContext, home, path)).toEqual({ autoResize: false, maxDimension: 1200 });
  });

  it('writes into a settings file that does not exist yet', async () => {
    expect(
      await savePiImageSettingsAsync(testFs, { autoResize: false, maxDimension: 1024 }, ioContext, home, path),
    ).toEqual({
      autoResize: false,
      maxDimension: 1024,
    });
    expect(readSettings(piImageSettingsPath(home, path))).toEqual({
      images: { autoResize: false, maxDimension: 1024 },
    });
  });

  it('leaves every other Pi setting, and every other image key, alone', async () => {
    writeSettings(piImageSettingsPath(home, path), {
      theme: 'po',
      images: { autoResize: false, somethingPiAdded: 'keep me' },
    });

    await savePiImageSettingsAsync(testFs, { maxDimension: 900 }, ioContext, home, path);

    expect(readSettings(piImageSettingsPath(home, path))).toEqual({
      theme: 'po',
      images: { autoResize: false, somethingPiAdded: 'keep me', maxDimension: 900 },
    });
  });

  it('reads and writes the same files over a FileSystem', async () => {
    const files = createNodePlatform().env(home);
    writeSettings(path.join(home, '.pi', 'settings.json'), { images: { autoResize: false, maxDimension: 800 } });
    writeSettings(piImageSettingsPath(home, path), { theme: 'po', images: { maxDimension: 1200 } });
    expect(await readPiImageSettings(files, context, home, path)).toEqual(
      await readPiImageSettings(testFs, ioContext, home, path),
    );

    expect(await savePiImageSettingsAsync(files, { maxDimension: 900 }, context, home, path)).toEqual({
      autoResize: false,
      maxDimension: 900,
    });
    expect(readSettings(piImageSettingsPath(home, path))).toEqual({ theme: 'po', images: { maxDimension: 900 } });
    expect(fs.statSync(piImageSettingsPath(home, path)).mode & 0o777).toBe(0o600);
  });

  it('queues concurrent async saves so no update is lost', async () => {
    const files = createNodePlatform().env(home);
    await Promise.all([
      savePiImageSettingsAsync(files, { autoResize: false }, context, home, path),
      savePiImageSettingsAsync(files, { maxDimension: 700 }, context, home, path),
    ]);
    expect(readSettings(piImageSettingsPath(home, path))).toEqual({ images: { autoResize: false, maxDimension: 700 } });
  });
});
