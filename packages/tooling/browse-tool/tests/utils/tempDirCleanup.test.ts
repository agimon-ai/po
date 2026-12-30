import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupOrphanedBrowserTempDirs,
  CLOAK_USER_DATA_PREFIX,
  EXTENSION_USER_DATA_PREFIX,
  TEMP_DIR_OWNER_FILE,
  writeTempDirOwner,
} from '../../src/utils/tempDirCleanup';

const HOUR_MS = 60 * 60 * 1000;

describe('cleanupOrphanedBrowserTempDirs', () => {
  let fakeTmp: string;

  const makeDir = (name: string, ageMs: number, ownerPid?: number): string => {
    const dir = path.join(fakeTmp, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, 'marker'), 'x');
    if (ownerPid !== undefined) {
      writeFileSync(
        path.join(dir, TEMP_DIR_OWNER_FILE),
        JSON.stringify({ pid: ownerPid, createdAt: new Date(Date.now() - ageMs).toISOString() }),
        { mode: 0o600 },
      );
    }
    const when = new Date(Date.now() - ageMs);
    utimesSync(dir, when, when);
    return dir;
  };

  const exists = async (dir: string): Promise<boolean> =>
    fs
      .access(dir)
      .then(() => true)
      .catch(() => false);

  beforeEach(() => {
    fakeTmp = mkdtempSync(path.join(os.tmpdir(), 'browse-tool-sweep-test-'));
    vi.spyOn(os, 'tmpdir').mockReturnValue(fakeTmp);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(fakeTmp, { recursive: true, force: true });
  });

  it('removes directories whose verified owner pid is dead', async () => {
    const deadProxy = makeDir('proxy-auth-ext-dead', 1000, 999991);
    const deadStealth = makeDir('stealth-chrome-dead', 1000, 999992);
    const deadExtension = makeDir(`${EXTENSION_USER_DATA_PREFIX}dead`, 1000, 999993);
    const deadCloak = makeDir(`${CLOAK_USER_DATA_PREFIX}dead`, 1000, 999994);

    const removed = await cleanupOrphanedBrowserTempDirs(
      {
        tempRoot: fakeTmp,
        isProcessAlive: () => false,
      },
      path,
      fs,
    );

    expect(removed).toBe(4);
    expect(await exists(deadProxy)).toBe(false);
    expect(await exists(deadStealth)).toBe(false);
    expect(await exists(deadExtension)).toBe(false);
    expect(await exists(deadCloak)).toBe(false);
  });

  it('keeps directories whose owner pid is still alive regardless of age', async () => {
    const liveProxy = makeDir('proxy-auth-ext-live', 48 * HOUR_MS, process.pid);
    const liveStealth = makeDir('stealth-chrome-live', 48 * HOUR_MS, process.pid);

    const removed = await cleanupOrphanedBrowserTempDirs(
      {
        tempRoot: fakeTmp,
        isProcessAlive: () => true,
      },
      path,
      fs,
    );

    expect(removed).toBe(0);
    expect(await exists(liveProxy)).toBe(true);
    expect(await exists(liveStealth)).toBe(true);
  });

  it('never removes old directories lacking a verified ownership marker (never age-only)', async () => {
    const oldUnowned = makeDir('proxy-auth-ext-unowned', 100 * HOUR_MS);
    const oldInvalid = makeDir('stealth-chrome-invalid', 100 * HOUR_MS);
    writeFileSync(path.join(oldInvalid, TEMP_DIR_OWNER_FILE), '{not-json');

    const removed = await cleanupOrphanedBrowserTempDirs(
      {
        tempRoot: fakeTmp,
        isProcessAlive: () => false,
      },
      path,
      fs,
    );

    expect(removed).toBe(0);
    expect(await exists(oldUnowned)).toBe(true);
    expect(await exists(oldInvalid)).toBe(true);
  });

  it('writes private ownership metadata with 0700 dir and 0600 marker permissions', async () => {
    const dir = makeDir('proxy-auth-ext-perms', 0);
    await writeTempDirOwner(dir, path, fs, 12345);

    const dirStat = await fs.stat(dir);
    const fileStat = await fs.stat(path.join(dir, TEMP_DIR_OWNER_FILE));
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
  });

  it('never touches directories it did not create', async () => {
    const foreign = makeDir('some-other-tool-cache', 100 * HOUR_MS, 999999);

    const removed = await cleanupOrphanedBrowserTempDirs(
      {
        tempRoot: fakeTmp,
        isProcessAlive: () => false,
      },
      path,
      fs,
    );

    expect(removed).toBe(0);
    expect(await exists(foreign)).toBe(true);
  });
});
