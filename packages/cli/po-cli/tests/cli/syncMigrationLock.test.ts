import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { migrationLockProblems } from '../../src/cli/commands/sync';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('po sync --check migration locks', () => {
  it('does not execute a repository checker supplied by an unrelated workspace', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-sync-untrusted-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'scripts'));
    await fs.writeFile(path.join(root, 'scripts/check-db-migrations.mjs'), "throw new Error('untrusted script ran');");
    expect(await migrationLockProblems(root)).toEqual([]);
  });

  it('runs the generator checker in its own checkout and reports drift', async () => {
    const root = path.resolve(import.meta.dirname, '../../../../..');
    const files = cliHost.files(root);
    vi.spyOn(cliHost, 'files').mockReturnValue(files);
    const exec = vi
      .spyOn(files, 'exec')
      .mockResolvedValueOnce({ ok: true, value: { exitCode: 0 } })
      .mockImplementationOnce(async (_, options, context) => {
        options?.onOutput?.('migration snapshot drift', context, { stream: 'stderr' });
        return { ok: true, value: { exitCode: 1 } };
      });
    expect(await migrationLockProblems(root)).toEqual([]);
    expect(exec).toHaveBeenCalledWith(
      [cliHost.execPath, 'scripts/check-db-migrations.mjs'],
      expect.objectContaining({ cwd: root }),
      expect.anything(),
    );
    expect(await migrationLockProblems(root)).toEqual(['migration snapshot drift']);
  });
});
