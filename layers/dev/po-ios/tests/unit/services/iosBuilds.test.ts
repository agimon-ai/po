import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { createIosBuildRegistry, createIosBuilds, removeIosBuildsSession } from '../../../src/services/iosBuilds';
import type { IosBuildsOptions } from '../../../src/services/iosBuilds/type';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ios-builds-'));
  directories.push(directory);
  const file = path.join(directory, 'App.ipa');
  await fs.writeFile(file, 'already produced build');
  let stored: unknown;
  const shareRegisteredFile = vi.fn<NonNullable<IosBuildsOptions['shareRegisteredFile']>>();
  const options: IosBuildsOptions = {
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 'owner',
    artifactDirectory: directory,
    registry: {
      read: async () => structuredClone(stored),
      write: async (value) => {
        stored = structuredClone(value);
      },
    },
    openArtifact: async (relative) => {
      // This fixture host only owns one path. Production uses openArtifact's secure containment walk.
      if (relative !== 'App.ipa') throw new Error('Host refused artifact');
      const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = await handle.stat();
      return {
        identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
        size: stat.size,
        close: () => handle.close(),
        stream: () =>
          Readable.toWeb(handle.createReadStream({ start: 0, end: stat.size - 1 })) as ReadableStream<Uint8Array>,
      };
    },
    shareRegisteredFile,
  };
  return { directory, file, options, shareRegisteredFile, service: createIosBuilds(options), stored: () => stored };
}

describe('registered iOS builds', () => {
  it('uses the existing DB for a restart-safe owner-scoped latest registration', async () => {
    const f = await fixture();
    const db = await createTestPoDb();
    try {
      await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
      const registry = createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'owner');
      const service = createIosBuilds({ ...f.options, registry });
      const build = await service.register({ artifactPath: 'App.ipa' });
      const restarted = createIosBuilds({
        ...f.options,
        registry: createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'owner'),
      });
      expect(await restarted.latest()).toEqual(build);
      expect(
        await createIosBuilds({
          ...f.options,
          sessionId: 'other',
          registry: createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'other'),
        }).latest(),
      ).toBeUndefined();
      await expect(
        createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'other').write(
          await registry.read(),
        ),
      ).rejects.toThrow(/foreign/u);
    } finally {
      await db.close();
    }
  });
  it.each(['sqlite', 'postgres'])(
    'replays missed build purges and removes only the target session on %s',
    async (dialect) => {
      const f = await fixture();
      const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : undefined);
      try {
        const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-ios' });
        await namespace.migrate(migration.migrations, models);
        const owner = createIosBuilds({
          ...f.options,
          registry: createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'owner'),
        });
        await owner.register({ artifactPath: 'App.ipa' });
        const other = createIosBuilds({
          ...f.options,
          sessionId: 'other',
          registry: createIosBuildRegistry(scopedNamespace(db.namespace(migration.prefix, migration)), 'other'),
        });
        await other.register({ artifactPath: 'App.ipa' });
        await owner.register({ artifactPath: 'App.ipa' });
        await db.notifySessionRemoved('owner');
        const stop = await scopedNamespace(namespace).onSessionRemoved(removeIosBuildsSession);
        expect(await owner.latest()).toBeUndefined();
        expect(await other.latest()).toBeDefined();
        await db.notifySessionRemoved('other');
        expect(await other.latest()).toBeUndefined();
        stop();
      } finally {
        await db.close();
      }
    },
    30000,
  );
  it('persists detached metadata and pinned identity across service restart without publishing', async () => {
    const f = await fixture();
    expect(await f.service.latest()).toBeUndefined();
    const build = await f.service.register({ artifactPath: 'App.ipa', name: 'My app.ipa' });
    expect(build).toMatchObject({ name: 'My app.ipa', artifactPath: 'App.ipa', size: 22 });
    expect(await createIosBuilds(f.options).latest()).toEqual(build);
    build.name = 'mutated';
    expect((await f.service.latest())?.name).toBe('My app.ipa');
    expect(f.shareRegisteredFile).not.toHaveBeenCalled();
    expect(JSON.stringify(f.stored())).not.toMatch(/https?:|token|url/iu);
    expect(JSON.stringify(f.stored())).not.toContain(f.directory);
  });

  it('refuses paths, unknown browser-style overrides, foreign owners and unregistered IDs', async () => {
    const f = await fixture();
    for (const artifactPath of [
      '/App.ipa',
      '../App.ipa',
      'a/../App.ipa',
      './App.ipa',
      'a\\App.ipa',
      'a//App.ipa',
      'C:/App.ipa',
    ])
      await expect(f.service.register({ artifactPath })).rejects.toThrow();
    await expect(f.service.register({ artifactPath: 'App.ipa', trusted: true } as never)).rejects.toThrow();
    const build = await f.service.register({ artifactPath: 'App.ipa' });
    expect(await f.service.share('App.ipa')).toMatchObject({ ok: false, reason: 'missing' });
    await expect(createIosBuilds({ ...f.options, sessionId: 'other' }).latest()).rejects.toThrow(/foreign/u);
    await expect(createIosBuilds({ ...f.options, sessionId: 'other' }).share(build.id)).rejects.toThrow(/foreign/u);
  });

  it('refuses replaced, edited, deleted and symlinked builds, including after restart', async () => {
    for (const change of ['edited', 'replaced', 'deleted', 'symlink']) {
      const f = await fixture();
      const build = await f.service.register({ artifactPath: 'App.ipa' });
      if (change === 'edited') await fs.appendFile(f.file, 'changed');
      else {
        await fs.unlink(f.file);
        if (change === 'replaced') await fs.writeFile(f.file, 'already produced build');
        if (change === 'symlink') {
          await fs.writeFile(path.join(f.directory, 'other'), 'already produced build');
          await fs.symlink(path.join(f.directory, 'other'), f.file);
        }
      }
      const restarted = createIosBuilds(f.options);
      expect(await restarted.latest()).toBeUndefined();
      expect(await restarted.share(build.id)).toMatchObject({ ok: false, reason: 'changed' });
      expect(f.shareRegisteredFile).not.toHaveBeenCalled();
    }
  });

  it('publishes only on explicit share and revalidates its server-side opener', async () => {
    const f = await fixture();
    const build = await f.service.register({ artifactPath: 'App.ipa' });
    f.shareRegisteredFile.mockResolvedValue({
      url: 'https://example.test/ephemeral',
      expiresAt: 123,
      fileName: 'App.ipa',
      size: 22,
      mimeType: 'application/octet-stream',
      maxDownloads: 3,
      revoke() {},
    });
    expect(await f.service.share(build.id)).toEqual({
      ok: true,
      url: 'https://example.test/ephemeral',
      expiresAt: 123,
    });
    const descriptor = f.shareRegisteredFile.mock.calls[0]![0];
    const opened = await descriptor.open();
    await opened.close();
    await fs.appendFile(f.file, 'changed after share');
    await expect(descriptor.open()).rejects.toThrow(/changed/u);
    expect(JSON.stringify(f.stored())).not.toContain('ephemeral');
  });

  it('handles remote-off and unavailable without leaking host errors or URLs', async () => {
    const f = await fixture();
    const build = await f.service.register({ artifactPath: 'App.ipa' });
    const noSharing = createIosBuilds({ ...f.options, shareRegisteredFile: undefined });
    expect(await noSharing.share(build.id)).toMatchObject({ ok: false, reason: 'unavailable' });
    f.shareRegisteredFile.mockRejectedValue(
      new Error('Remote access is off, so Po cannot share files with remote MCP servers. Turn it on and retry.'),
    );
    expect(await f.service.share(build.id)).toMatchObject({ ok: false, reason: 'remote-off' });
    f.shareRegisteredFile.mockRejectedValue(new Error('https://secret.invalid/bearer'));
    expect(JSON.stringify(await f.service.share(build.id))).not.toContain('secret');
  });

  it('keeps queued registrations and readers ordered across a failed write', async () => {
    const f = await fixture();
    const input = { artifactPath: 'App.ipa' };
    const previous = await f.service.register(input);
    vi.spyOn(f.options.registry, 'write').mockRejectedValueOnce(new Error('disk full'));
    const failed = expect(f.service.register(input)).rejects.toThrow('disk full');
    const next = f.service.register(input);
    const latest = f.service.latest();
    const share = f.service.share(previous.id);
    await failed;
    expect(await latest).toEqual(await next);
    expect(await share).toMatchObject({ ok: false, reason: 'missing' });
    expect(f.shareRegisteredFile).not.toHaveBeenCalled();
  });

  it('serializes concurrent durable registrations and does not advertise failed writes', async () => {
    const f = await fixture();
    const builds = await Promise.all([
      f.service.register({ artifactPath: 'App.ipa' }),
      f.service.register({ artifactPath: 'App.ipa' }),
    ]);
    expect((f.stored() as unknown[]).length).toBe(1);
    expect(await f.service.latest()).toEqual(builds[1]);
    const failed = createIosBuilds({
      ...f.options,
      registry: {
        ...f.options.registry,
        write: async () => {
          throw new Error('disk full');
        },
      },
    });
    await expect(failed.register({ artifactPath: 'App.ipa' })).rejects.toThrow('disk full');
    expect(await failed.latest()).toEqual(builds[1]);
  });
});
