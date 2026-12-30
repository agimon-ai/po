import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createHelpMutationCoordinator,
  DefaultHelpSkillMaterializer,
  defaultHelpCacheRoot,
  HelpIndexCache,
  type HelpMutationCoordinator,
  type HelpStorageHost,
  resolveHelpPackageIdentity,
  sha256Hex,
} from '../../../src/services/helpStorage';
import type { ResolvedHelpIndex } from '../../../src/types/help';

const SOURCE = '@agimon-ai/example-help';
const platform = createNodePlatform();

function makeHost(
  root: string,
  overrides: Partial<FileSystem> = {},
  coordinator?: HelpMutationCoordinator,
): HelpStorageHost {
  const base = platform.env(root);
  const fileSystem = new Proxy(base, {
    get(target, property, receiver) {
      if (property in overrides) return overrides[property as keyof FileSystem];
      return Reflect.get(target, property, receiver);
    },
  });
  return { fileSystem, path: platform.path, ...(coordinator ? { coordinator } : {}) };
}

function writePackage(root: string, version = '1.2.3'): string {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: SOURCE, version }));
  const modulePath = path.join(root, 'dist', 'extension.mjs');
  fs.writeFileSync(modulePath, 'export default () => {};\n');
  return modulePath;
}

describe('Help package identity and private storage', () => {
  let temporaryRoot: string;
  let packageRoot: string;
  let modulePath: string;
  let cacheRoot: string;
  let coordinator: HelpMutationCoordinator;
  let host: HelpStorageHost;

  beforeEach(() => {
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-help-storage-'));
    packageRoot = path.join(temporaryRoot, 'package');
    modulePath = writePackage(packageRoot);
    packageRoot = fs.realpathSync(packageRoot);
    modulePath = fs.realpathSync(modulePath);
    cacheRoot = path.join(temporaryRoot, 'cache');
    coordinator = createHelpMutationCoordinator();
    host = makeHost(temporaryRoot, {}, coordinator);
  });

  afterEach(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));

  it('derives package identity only from the nearest matching file module', async () => {
    expect(await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host)).toEqual({
      source: SOURCE,
      version: '1.2.3',
      packageRoot,
      modulePath,
    });
    await expect(
      resolveHelpPackageIdentity(pathToFileURL(modulePath).href, '@agimon-ai/wrong', host),
    ).rejects.toThrowError('does not match');
    await expect(resolveHelpPackageIdentity('https://example.com/extension.mjs', SOURCE, host)).rejects.toThrowError(
      'must use file',
    );
  });

  it('rejects package names that cannot form exact registry paths', async () => {
    const unsafeSource = 'example/../escape';
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: unsafeSource, version: '1.2.3' }));

    await expect(resolveHelpPackageIdentity(pathToFileURL(modulePath).href, unsafeSource, host)).rejects.toThrowError(
      'valid lowercase npm package name',
    );
  });

  it('rejects invalid versions, malformed manifests, directories, and orphan modules', async () => {
    writePackage(packageRoot, '^1.2.3');
    await expect(resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host)).rejects.toThrowError(
      'exact semantic',
    );

    fs.writeFileSync(path.join(packageRoot, 'package.json'), '{');
    await expect(resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host)).rejects.toThrowError(
      'Cannot read',
    );

    fs.writeFileSync(path.join(packageRoot, 'package.json'), '[]');
    await expect(resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host)).rejects.toThrowError(
      'must contain',
    );

    fs.rmSync(path.join(packageRoot, 'package.json'));
    await expect(resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host)).rejects.toThrowError(
      'Cannot find',
    );
    await expect(resolveHelpPackageIdentity(pathToFileURL(packageRoot).href, SOURCE, host)).rejects.toThrowError(
      'not a regular file',
    );
  });

  it('publishes immutable verified cache entries and ignores partial or corrupt entries', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const cache = new HelpIndexCache(cacheRoot, host);
    const bytes = new TextEncoder().encode('# Example Help\n');
    const signal = new AbortController().signal;
    const published = await cache.publish(identity, bytes, 'sha256-integrity', 'https://unpkg.com/pkg@1.2.3/', signal);

    expect(await cache.read(identity)).toMatchObject({
      filePath: published.filePath,
      digest: sha256Hex(bytes),
      referenceBase: 'https://unpkg.com/pkg@1.2.3/',
    });
    expect(await cache.publish(identity, bytes, 'ignored', 'ignored', signal)).toEqual(await cache.read(identity));
    expect(fs.statSync(published.filePath).mode & 0o777).toBe(0o600);

    fs.writeFileSync(published.filePath, '# Corrupt\n');
    expect(await cache.read(identity)).toBeUndefined();
    await cache.discard(identity);
    expect(await cache.read(identity)).toBeUndefined();
  });

  it('shares the completed winner of a concurrent publication race', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const cache = new HelpIndexCache(cacheRoot, host);
    const bytes = new TextEncoder().encode('# Example Help\n');
    const signal = new AbortController().signal;
    const otherCache = new HelpIndexCache(cacheRoot, host);
    const [winner, published] = await Promise.all([
      cache.publish(identity, bytes, 'winner-integrity', 'https://unpkg.com/winner/', signal),
      otherCache.publish(identity, bytes, 'loser-integrity', 'https://unpkg.com/loser/', signal),
    ]);

    expect(published).toEqual({ ...winner, bytes: Buffer.from(bytes) });

    expect(published).toMatchObject({
      integrity: 'winner-integrity',
      referenceBase: 'https://unpkg.com/winner/',
    });
    expect(await cache.read(identity)).toEqual(published);
    expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(cache.entryDirectory(identity))]);
  });

  it.each([false, true])(
    'preserves an independent module winner after a stale miss (write failure: %s)',
    async (fail) => {
      vi.resetModules();
      const independent = await import('../../../src/services/helpStorage');
      expect(independent.HelpIndexCache).not.toBe(HelpIndexCache);
      const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
      const other = new independent.HelpIndexCache(cacheRoot, makeHost(temporaryRoot));
      const bytes = new TextEncoder().encode('# Good');
      const signal = new AbortController().signal;
      const baseFs = platform.env(temporaryRoot);
      let winnerPath = '';
      let firstCreate = true;
      let shouldFailWrite = false;
      const racedHost = makeHost(temporaryRoot, {
        async createDir(dirPath, options, context) {
          if (firstCreate) {
            firstCreate = false;
            const winner = await other.publish(identity, bytes, 'winner', 'base', signal);
            winnerPath = winner.filePath;
            if (fail) shouldFailWrite = true;
          }
          return baseFs.createDir(dirPath, options, context);
        },
        async writeFileWithOptions(filePath, content, options, context) {
          if (shouldFailWrite) {
            shouldFailWrite = false;
            throw new Error('stage failed');
          }
          return baseFs.writeFileWithOptions!(filePath, content, options, context);
        },
        async writeFile(filePath, content, context) {
          if (shouldFailWrite) {
            shouldFailWrite = false;
            throw new Error('stage failed');
          }
          return baseFs.writeFile(filePath, content, context);
        },
      });
      const cache = new HelpIndexCache(cacheRoot, racedHost);
      const publish = cache.publish(identity, bytes, 'loser', 'base', signal);
      if (fail) await expect(publish).rejects.toThrow('stage failed');
      else await expect(publish).resolves.toMatchObject({ integrity: 'winner' });
      expect(fs.readFileSync(winnerPath, 'utf8')).toBe('# Good');
      expect(await other.read(identity)).toMatchObject({ integrity: 'winner' });
      expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(cache.entryDirectory(identity))]);
    },
  );

  it('does not discard a valid replacement using a stale invalid digest', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const cache = new HelpIndexCache(cacheRoot, host);
    const signal = new AbortController().signal;
    const bad = await cache.publish(identity, new Uint8Array(), 'bad', 'base', signal);
    await cache.discard(identity);
    await cache.publish(identity, new TextEncoder().encode('# Good'), 'good', 'base', signal);
    await Effect.runPromise(cache.discardEffect(identity, bad.digest));
    expect(await cache.read(identity)).toMatchObject({ integrity: 'good' });
  });

  it('leaves another owner’s guard intact and fails closed on contention', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const baseFs = platform.env(temporaryRoot);
    let failRename = false;
    const testHost = makeHost(temporaryRoot, {
      async renameFile(sourcePath, destinationPath, context) {
        if (failRename) {
          failRename = false;
          throw new Error('rename failed');
        }
        return baseFs.renameFile(sourcePath, destinationPath, context);
      },
    });
    const cache = new HelpIndexCache(cacheRoot, testHost);
    const lock = cache.entryDirectory(identity) + '.lock';
    fs.mkdirSync(lock, { recursive: true });
    const bytes = new TextEncoder().encode('# Help');
    const signal = new AbortController().signal;
    await expect(cache.publish(identity, bytes, 'sri', 'base', signal)).rejects.toThrow('EEXIST');
    expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(lock)]);
    fs.rmdirSync(lock);
    failRename = true;
    await expect(cache.publish(identity, bytes, 'sri', 'base', signal)).rejects.toThrow('rename failed');
    expect(fs.readdirSync(cacheRoot)).toEqual([]);
    await expect(cache.publish(identity, bytes, 'sri', 'base', signal)).resolves.toMatchObject({ integrity: 'sri' });
  });

  it('orders discard after an in-flight publication and allows a later publication', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const baseFs = platform.env(temporaryRoot);
    const bytes = new TextEncoder().encode('# Example Help\n');
    const signal = new AbortController().signal;
    let notifyWriting!: () => void;
    let resumeWriting!: () => void;
    const writing = new Promise<void>((resolve) => {
      notifyWriting = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      resumeWriting = resolve;
    });
    let pauseNext = true;
    const pausedHost = makeHost(
      temporaryRoot,
      {
        async writeFileWithOptions(filePath, content, options, context) {
          if (pauseNext) {
            pauseNext = false;
            notifyWriting();
            await resume;
          }
          return baseFs.writeFileWithOptions!(filePath, content, options, context);
        },
        async writeFile(filePath, content, context) {
          if (pauseNext) {
            pauseNext = false;
            notifyWriting();
            await resume;
          }
          return baseFs.writeFile(filePath, content, context);
        },
      },
      coordinator,
    );
    const cache = new HelpIndexCache(cacheRoot, pausedHost);
    const otherCache = new HelpIndexCache(cacheRoot, host);
    try {
      const publishing = cache.publish(identity, bytes, 'first', 'first', signal);
      await writing;
      expect(await cache.read(identity)).toBeUndefined();
      const discarding = otherCache.discard(identity);
      resumeWriting();
      await Promise.all([publishing, discarding]);
      expect(await cache.read(identity)).toBeUndefined();
      expect(fs.readdirSync(cacheRoot)).toEqual([]);

      const [, published] = await Promise.all([
        cache.discard(identity),
        otherCache.publish(identity, bytes, 'second', 'second', signal),
      ]);
      expect(await cache.read(identity)).toEqual({ ...published, bytes: Buffer.from(bytes) });
      expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(cache.entryDirectory(identity))]);
    } finally {
      resumeWriting();
    }
  });

  it('cleans a cancelled partial write and does not poison queued mutations', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const baseFs = platform.env(temporaryRoot);
    const bytes = new TextEncoder().encode('# Example Help\n');
    const controller = new AbortController();
    let abortAfterNext = true;
    const abortingHost = makeHost(temporaryRoot, {
      async writeFileWithOptions(filePath, content, options, context) {
        const result = await baseFs.writeFileWithOptions!(filePath, content, options, context);
        if (abortAfterNext) {
          abortAfterNext = false;
          controller.abort();
        }
        return result;
      },
      async writeFile(filePath, content, context) {
        const result = await baseFs.writeFile(filePath, content, context);
        if (abortAfterNext) {
          abortAfterNext = false;
          controller.abort();
        }
        return result;
      },
    });
    const cache = new HelpIndexCache(cacheRoot, abortingHost);
    await expect(cache.publish(identity, bytes, 'sri', 'base', controller.signal)).rejects.toThrowError('cancelled');
    expect(await cache.read(identity)).toBeUndefined();
    expect(fs.readdirSync(cacheRoot)).toEqual([]);
    const published = await cache.publish(identity, bytes, 'sri', 'base', new AbortController().signal);
    expect(await cache.read(identity)).toEqual({ ...published, bytes: Buffer.from(bytes) });
  });

  it('does not publish when already aborted and uses the standard cache root', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const controller = new AbortController();
    controller.abort();

    await expect(
      new HelpIndexCache(cacheRoot, host).publish(identity, new Uint8Array(), 'sri', 'base', controller.signal),
    ).rejects.toThrowError('cancelled');
    expect(defaultHelpCacheRoot('/home/test', {}, platform.path)).toBe(path.join('/home/test', '.po', 'llms-cache'));
  });

  it('materializes stable private SKILL.md wrappers and observes cancellation', async () => {
    const identity = await resolveHelpPackageIdentity(pathToFileURL(modulePath).href, SOURCE, host);
    const index: ResolvedHelpIndex = {
      identity,
      location: 'local',
      filePath: path.join(packageRoot, 'llms.txt'),
      referenceBase: packageRoot,
      byteLength: 15,
      digest: 'index-digest',
    };
    const contribution = {
      source: SOURCE,
      moduleUrl: pathToFileURL(modulePath).href,
      skills: [{ name: 'example-help', description: 'Explain this package.' }],
    };
    const materializer = new DefaultHelpSkillMaterializer(cacheRoot, host);
    const signal = new AbortController().signal;
    const other = new DefaultHelpSkillMaterializer(cacheRoot, host);
    const [first, second] = await Promise.all([
      materializer.materialize(contribution, index, signal),
      other.materialize(contribution, index, signal),
    ]);
    expect(fs.readdirSync(path.join(cacheRoot, 'wrappers'))).toEqual([path.basename(first[0]!.baseDir)]);
    expect(await materializer.materialize(contribution, index, signal)).toEqual(first);
    expect(second).toEqual(first);
    expect(fs.readFileSync(first[0]!.filePath, 'utf8')).toContain('Explain this package.');
    expect(fs.statSync(first[0]!.filePath).mode & 0o777).toBe(0o600);
    const alternate = await other.materialize(
      contribution,
      { ...index, referenceBase: 'https://example.org/other/' },
      signal,
    );
    expect(alternate[0]!.filePath).not.toBe(first[0]!.filePath);
    expect(fs.readFileSync(first[0]!.filePath, 'utf8')).not.toContain('https://example.org/other/');

    const controller = new AbortController();
    controller.abort();
    await expect(materializer.materialize(contribution, index, controller.signal)).rejects.toThrowError('cancelled');
  });
});
