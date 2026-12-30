import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index.js';
import { BoundBrowserError } from '../../src/dataTypes/boundBrowserErrors.js';
import { createBoundBrowserBacking } from '../../src/services/BoundBrowserRuntime.js';
import { ProfileService } from '../../src/services/ProfileService.js';
import { environmentPartitionSegment, partitionProfilesDirectory } from '../../src/utils/environmentPartition.js';
import { bindOwnerAsyncContext, currentEnvironmentId, runWithOwner } from '../../src/utils/ownerContext.js';

bindOwnerAsyncContext(nodeAsyncContext());

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'browse-env-partition-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('environmentPartition', () => {
  it('encodes stable environment IDs into distinct, safe, case-insensitive-FS-safe segments', () => {
    const segA = environmentPartitionSegment('env-A');
    const sega = environmentPartitionSegment('env-a');
    expect(segA).not.toBe(sega);
    expect(segA).toMatch(/^[a-z0-9-]+$/);
    expect(sega).toMatch(/^[a-z0-9-]+$/);

    const traversal = environmentPartitionSegment('../etc/passwd');
    expect(traversal).toMatch(/^[a-z0-9-]+$/);
    expect(traversal).not.toContain('..');
    expect(traversal).not.toContain('/');

    const longId = 'env-' + 'x'.repeat(200);
    const longSeg = environmentPartitionSegment(longId);
    expect(longSeg).toMatch(/^env-sha256-[a-f0-9]{64}$/);
    expect(longSeg).toBe(environmentPartitionSegment(longId));

    expect(() => environmentPartitionSegment('')).toThrow();
    expect(() => environmentPartitionSegment('   ')).toThrow();
  });

  it('partitions ProfileService storageState and never imports legacy unpartitioned state', async () => {
    const baseDir = await makeTempDir();
    // Seed legacy unpartitioned state.
    const legacyDir = join(baseDir, 'shared');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, 'profile.json'),
      JSON.stringify({ name: 'shared', browserType: 'chromium', createdAt: 'now', updatedAt: 'now' }),
    );
    await writeFile(
      join(legacyDir, 'storage-state.json'),
      JSON.stringify({ cookies: [{ name: 'legacy', value: 'secret' }], origins: [] }),
    );

    const envA = new ProfileService({ profilesDirectory: baseDir, environmentId: 'env-a', strictStorage: true }, path);
    const envB = new ProfileService({ profilesDirectory: baseDir, environmentId: 'env-b', strictStorage: true }, path);

    // Legacy state must not appear in either environment.
    expect(await envA.get('shared')).toBeNull();
    expect(await envB.get('shared')).toBeNull();
    expect(await envA.loadStorageState('shared')).toBeNull();
    expect(await envB.loadStorageState('shared')).toBeNull();

    // Save distinct state into A and B.
    await envA.create({ name: 'shared', browserType: 'chromium' });
    await envA.saveStorageState('shared', {
      cookies: [{ name: 'session', value: 'token-a' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'env', value: 'A' }] }],
    });

    await envB.create({ name: 'shared', browserType: 'chromium' });
    await envB.saveStorageState('shared', {
      cookies: [{ name: 'session', value: 'token-b' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'env', value: 'B' }] }],
    });

    // Late save on A's instance must not touch B.
    await envA.saveStorageState('shared', {
      cookies: [{ name: 'session', value: 'token-a-late' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'env', value: 'A-late' }] }],
    });

    expect(await envB.loadStorageState('shared')).toEqual({
      cookies: [{ name: 'session', value: 'token-b' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'env', value: 'B' }] }],
    });

    // A -> B -> A reopen restores A's persisted state.
    const envAReopened = new ProfileService(
      {
        profilesDirectory: baseDir,
        environmentId: 'env-a',
        strictStorage: true,
      },
      path,
    );
    expect(await envAReopened.loadStorageState('shared')).toEqual({
      cookies: [{ name: 'session', value: 'token-a-late' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'env', value: 'A-late' }] }],
    });
    expect(envAReopened.getProfilesDir()).toBe(partitionProfilesDirectory(baseDir, 'env-a', path));
  });

  it('propagates environmentId through runWithOwner ambient context', () => {
    expect(currentEnvironmentId()).toBeUndefined();
    runWithOwner(
      'po-s1',
      () => {
        expect(currentEnvironmentId()).toBe('env-a');
        runWithOwner(
          'po-s1',
          () => {
            expect(currentEnvironmentId()).toBe('env-b');
          },
          undefined,
          undefined,
          undefined,
          undefined,
          'env-b',
        );
        expect(currentEnvironmentId()).toBe('env-a');
      },
      undefined,
      undefined,
      undefined,
      undefined,
      'env-a',
    );
    expect(currentEnvironmentId()).toBeUndefined();
  });

  it('rejects invalid environmentId in createBoundBrowserBacking', async () => {
    const baseDir = await makeTempDir();
    await expect(
      createBoundBrowserBacking({ profileName: 'work', profilesDirectory: baseDir, environmentId: '   ' }),
    ).rejects.toBeInstanceOf(BoundBrowserError);
  });
});
