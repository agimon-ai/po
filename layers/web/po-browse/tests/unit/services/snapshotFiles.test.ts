import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  downloadsDirectory,
  screenshotsDirectory,
  SNAPSHOTS_KEPT,
  writeArtifactSnapshot,
  writeSnapshot,
} from '../../../src/services/snapshotFiles';
import { createHostFs, hostPaths } from '../../fixtures/hostPaths';

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function fileErr(code: FileError['code'], nativeCode?: string): { ok: false; error: FileError } {
  return {
    ok: false,
    error: new FileError({ code, message: nativeCode ?? code, ...(nativeCode ? { nativeCode } : {}) }),
  };
}

let cwd: string;
let fs: FileSystem;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'po-browse-snap-'));
  fs = createHostFs(cwd);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

const png = new Uint8Array([137, 80, 78, 71]);

describe('writeSnapshot', () => {
  it('writes inside cwd with private modes and an inner .gitignore', async () => {
    const path = await writeSnapshot(
      fs,
      hostPaths,
      cwd,
      'Work Profile',
      'docs.example.com',
      png,
      new Date(2026, 0, 2, 3, 4, 5, 6),
    );
    expect(path).toBe('.tmp/po-browse/snapshots/work-profile/20260102-030405-006-docs-example-com.png');
    expect(await readFile(join(cwd, path))).toEqual(Buffer.from(png));
    expect((await stat(join(cwd, path))).mode & 0o777).toBe(0o600);
    expect((await stat(join(cwd, '.tmp/po-browse/snapshots/work-profile'))).mode & 0o777).toBe(0o700);
    expect(await readFile(join(cwd, '.tmp/po-browse/.gitignore'), 'utf8')).toBe('*\n');
  });

  it('creates the snapshot directory for concurrent writers that both see it missing', async () => {
    vi.spyOn(fs, 'fileInfo')
      .mockResolvedValueOnce(fileErr('not_found', 'ENOENT'))
      .mockResolvedValueOnce(fileErr('not_found', 'ENOENT'));
    const results = await Promise.allSettled([
      writeSnapshot(fs, hostPaths, cwd, 'work', 'a', png),
      writeSnapshot(fs, hostPaths, cwd, 'work', 'b', png),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        if (result.reason instanceof Error) throw result.reason;
        throw new Error('Concurrent snapshot write failed', { cause: result.reason });
      }
      expect(await readFile(join(cwd, result.value))).toEqual(Buffer.from(png));
    }
  });

  it('sanitizes ../ out of identity and host', async () => {
    const path = await writeSnapshot(fs, hostPaths, cwd, '../../etc', '../passwd', png);
    expect(path).toMatch(/^\.tmp\/po-browse\/snapshots\/etc\/\d{8}-\d{6}-\d{3}-passwd\.png$/);
  });

  it('refuses a symlinked .tmp', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'po-browse-out-'));
    try {
      await symlink(outside, join(cwd, '.tmp'));
      await expect(writeSnapshot(fs, hostPaths, cwd, 'work', 'a', png)).rejects.toThrow(/Refusing/);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a canonical destination outside the working directory', async () => {
    const root = await realpath(cwd);
    vi.spyOn(fs, 'canonicalPath')
      .mockResolvedValueOnce({ ok: true, value: root })
      .mockResolvedValueOnce({ ok: true, value: `${root}-outside` });
    await expect(writeSnapshot(fs, hostPaths, cwd, 'work', 'a', png)).rejects.toThrow(
      'Refusing to write snapshots outside the working directory.',
    );
    expect(await readdir(join(cwd, '.tmp/po-browse/snapshots/work'))).toEqual([]);
  });

  it('keeps the newest snapshots per identity', async () => {
    await mkdir(join(cwd, '.tmp'));
    for (let index = 0; index < SNAPSHOTS_KEPT + 3; index += 1) {
      await writeSnapshot(fs, hostPaths, cwd, 'work', 'a', png, new Date(2026, 0, 1, 0, 0, index));
    }
    const files = (await readdir(join(cwd, '.tmp/po-browse/snapshots/work'))).sort();
    expect(files).toHaveLength(SNAPSHOTS_KEPT);
    expect(files[0]).toBe('20260101-000003-000-a.png');
  });
});

describe('screenshotsDirectory', () => {
  it('accepts a real directory created by a concurrent caller', async () => {
    vi.spyOn(fs, 'fileInfo')
      .mockResolvedValueOnce(fileErr('not_found', 'ENOENT'))
      .mockResolvedValueOnce(fileErr('not_found', 'ENOENT'));
    const dir = join(await realpath(cwd), 'screenshots');
    expect(
      await Promise.allSettled([screenshotsDirectory(fs, hostPaths, cwd), screenshotsDirectory(fs, hostPaths, cwd)]),
    ).toEqual([
      { status: 'fulfilled', value: dir },
      { status: 'fulfilled', value: dir },
    ]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it.each(['symlink', 'file'])('rejects a %s after mkdir reports EEXIST', async (kind) => {
    const dir = join(cwd, 'screenshots');
    if (kind === 'symlink') await symlink(cwd, dir);
    else await writeFile(dir, png);
    vi.spyOn(fs, 'fileInfo').mockResolvedValueOnce(fileErr('not_found', 'ENOENT'));
    await expect(screenshotsDirectory(fs, hostPaths, cwd)).rejects.toThrow(/Refusing to write snapshots through/);
  });
});

describe('writeArtifactSnapshot', () => {
  it.each(['symlink', 'file'])('rejects a verified screenshots directory replaced with a %s', async (kind) => {
    const dir = await screenshotsDirectory(fs, hostPaths, cwd);
    await rm(dir, { recursive: true });
    if (kind === 'symlink') await symlink(cwd, dir);
    else await writeFile(dir, png);
    await expect(writeArtifactSnapshot(fs, hostPaths, dir, 'a', png)).rejects.toThrow(
      /Refusing to write snapshots through/,
    );
    expect(await readdir(cwd)).toEqual(['screenshots']);
  });

  it.each(['ENOSPC', 'EEXIST'])('cleans up a failed temp write only when it owns the temp file (%s)', async (code) => {
    const dir = await screenshotsDirectory(fs, hostPaths, cwd);
    const error = fsError(code);
    vi.spyOn(fs, 'writeFileWithOptions').mockImplementationOnce(async (temp) => {
      await writeFile(temp, png.subarray(0, 1), { flag: 'wx', mode: 0o600 });
      throw error;
    });
    await expect(writeArtifactSnapshot(fs, hostPaths, dir, 'a', png)).rejects.toBe(error);
    const files = await readdir(dir);
    if (code === 'EEXIST') {
      expect(files).toEqual([expect.stringMatching(/^\.snapshot-.*\.tmp$/)]);
      expect(await readFile(join(dir, files[0]!))).toEqual(Buffer.from(png.subarray(0, 1)));
    } else {
      expect(files).toEqual([]);
    }
  });

  it.each(['writeFileWithOptions', 'renameFile'] as const)(
    'reports cleanup failure alongside %s failure',
    async (operation) => {
      const dir = await screenshotsDirectory(fs, hostPaths, cwd);
      const primary = fsError('ENOSPC');
      const cleanup = fsError('EACCES');
      vi.spyOn(fs, operation).mockRejectedValueOnce(primary);
      vi.spyOn(fs, 'remove').mockRejectedValueOnce(cleanup);
      await expect(writeArtifactSnapshot(fs, hostPaths, dir, 'a', png)).rejects.toMatchObject({
        errors: [primary, cleanup],
      });
    },
  );

  it('removes the temporary file if rename fails', async () => {
    const dir = await screenshotsDirectory(fs, hostPaths, cwd);
    const error = fsError('EEXIST');
    vi.spyOn(fs, 'renameFile').mockRejectedValueOnce(error);
    await expect(writeArtifactSnapshot(fs, hostPaths, dir, 'a', png)).rejects.toBe(error);
    expect(await readdir(dir)).toEqual([]);
  });

  it('fails without fallback when the host lacks writeFileWithOptions', async () => {
    const dir = await screenshotsDirectory(fs, hostPaths, cwd);
    const noExclFs = Object.assign(Object.create(fs) as FileSystem, { writeFileWithOptions: undefined });
    await expect(writeArtifactSnapshot(noExclFs, hostPaths, dir, 'a', png)).rejects.toMatchObject({
      code: 'not_supported',
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it('saves into screenshots/ as an artifact path and prunes only its own snapshots', async () => {
    const dir = await screenshotsDirectory(fs, hostPaths, cwd);
    await writeFile(join(dir, 'agent-shot.png'), png);
    let path = '';
    for (let index = 0; index < SNAPSHOTS_KEPT + 2; index += 1)
      path = await writeArtifactSnapshot(fs, hostPaths, dir, '../Example.com', png, new Date(2026, 0, 1, 0, 0, index));
    expect(path).toBe('artifact:screenshots/snapshot-20260101-000021-000-example-com.png');
    const files = (await readdir(dir)).sort();
    expect((await stat(join(dir, path.slice('artifact:screenshots/'.length)))).mode & 0o777).toBe(0o600);
    expect(files).toContain('agent-shot.png');
    expect(files.filter((name) => name.startsWith('snapshot-'))).toHaveLength(SNAPSHOTS_KEPT);
    expect(files).not.toContain('snapshot-20260101-000000-000-example-com.png');
  });
});

describe('downloadsDirectory', () => {
  it('creates a private downloads folder inside the artifact root', async () => {
    const dir = await downloadsDirectory(fs, hostPaths, cwd);

    expect(dir).toBe(join(await realpath(cwd), 'downloads'));
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    await expect(downloadsDirectory(fs, hostPaths, cwd)).resolves.toBe(dir);
  });

  it('refuses a symlinked downloads folder', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'po-browse-out-'));
    try {
      await symlink(outside, join(cwd, 'downloads'));
      await expect(downloadsDirectory(fs, hostPaths, cwd)).rejects.toThrow(/Refusing/);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
