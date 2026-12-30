import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
import { isIosError } from '../../../src/dataTypes/iosErrors';
const [migration] = migrations;
import { createHelperBuild } from '../../../src/services/helperBuild';
import type { BuildFiles } from '../../../src/services/helperBuild/type';
import { createPoolStore } from '../../../src/services/poolStore';
import type { RunCommand } from '../../../src/services/simctl/type';

async function setup(options: { swift?: number; build?: number; configuredPath?: string } = {}) {
  const db = await createTestPoDb();
  await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
  const store = createPoolStore(scopedNamespace(db.namespace(migration.prefix, migration)));
  const present = new Set<string>();
  const calls: string[] = [];
  const run: RunCommand = vi.fn(async (argv) => {
    calls.push(argv.join(' '));
    if (argv[2] === '--version') return { exitCode: options.swift ?? 0, stdout: 'swift-driver 1.0\n', stderr: '' };
    if (argv.includes('--show-bin-path')) return { exitCode: 0, stdout: '/scratch/release\n', stderr: '' };
    if (argv[2] === 'build') return { exitCode: options.build ?? 0, stdout: '', stderr: 'error: bad\nline 2' };
    if (argv[0] === 'cp') present.add(argv[2]!);
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  const files: BuildFiles = {
    exists: async (filePath) => present.has(filePath),
    readText: async (filePath) => `source of ${filePath}`,
    createDir: async () => undefined,
  };
  const progress: string[] = [];
  const build = createHelperBuild({
    invocation: { runExit: Effect.runPromiseExit },
    digest: Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto)),
    run,
    files,
    store,
    sourceDirectory: '/pkg/native/sim-helper',
    cacheRoot: '/home/.po/ios/native',
    owner: 'server-1',
    onProgress: (message) => progress.push(message),
    lockPollMs: 5,
    ...(options.configuredPath === undefined ? {} : { configuredPath: options.configuredPath }),
  });
  return { build, calls, files, present, progress, store, db };
}

describe('helper build', () => {
  it('builds once into a folder keyed by toolchain and sources, then reuses it', async () => {
    const { build, calls, progress, store, db } = await setup();
    const binary = await build.binary();
    expect(binary).toBe('/home/.po/ios/native/5488142165a5d2c7/po-ios-sim-helper');
    expect(calls).toContain(
      `xcrun swift build -c release --package-path /pkg/native/sim-helper --scratch-path ${binary.replace('/po-ios-sim-helper', '')}/.build --product po-ios-sim-helper`,
    );
    expect(calls).toContain(`cp /scratch/release/po-ios-sim-helper ${binary}`);
    expect(progress).toHaveLength(1);
    expect(await build.binary()).toBe(binary);
    expect(calls.filter((call) => call.includes(' build '))).toHaveLength(2); // build and --show-bin-path
    // The lock is free again.
    expect(await store.acquireLock('helper-build', 'other', 10, Date.now())).toBe(true);
    await db.close();
  });

  it('rebuilds on request even when the binary exists', async () => {
    const { build, calls, db } = await setup();
    await build.binary();
    await Promise.all([build.binary(true), build.binary(true), build.binary()]);
    expect(calls.filter((call) => call.endsWith('--product po-ios-sim-helper'))).toHaveLength(2);
    await db.close();
  });

  it('does not publish a stale lookup overtaken by a forced rebuild', async () => {
    const { build, files, calls, db } = await setup();
    let resume!: (text: string) => void;
    const blocked = new Promise<string>((resolve) => {
      resume = resolve;
    });
    const read = vi.spyOn(files, 'readText').mockReturnValueOnce(blocked);
    const original = build.binary();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const rebuilt = await build.binary(true);
    resume('stale content');
    await expect(original).resolves.toBe(rebuilt);
    await expect(build.binary()).resolves.toBe(rebuilt);
    expect(calls.filter((call) => call.startsWith('cp '))).toHaveLength(1);
    await db.close();
  });

  it('waits for another server holding the build lock', async () => {
    const { build, store, db } = await setup();
    expect(await store.acquireLock('helper-build', 'server-2', Date.now() + 60_000, Date.now())).toBe(true);
    const building = build.binary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.releaseLock('helper-build', 'server-2');
    await expect(building).resolves.toMatch(/po-ios-sim-helper$/u);
    await db.close();
  });

  it('reports a missing toolchain, a failed build, and a missing configured helper', async () => {
    const noSwift = await setup({ swift: 1 });
    expect(isIosError(await noSwift.build.binary().catch((error: unknown) => error), 'IOS_NO_XCODE')).toBe(true);
    const failing = await setup({ build: 1 });
    await expect(failing.build.binary()).rejects.toThrow(/failed to build:\nerror: bad\nline 2/u);
    expect(await failing.store.acquireLock('helper-build', 'other', 10, Date.now())).toBe(true);
    // The failure is not cached.
    await expect(failing.build.binary()).rejects.toThrow(/failed to build/u);
    const configured = await setup({ configuredPath: '/opt/helper' });
    await expect(configured.build.binary()).rejects.toThrow(/ios.helperPath \/opt\/helper does not exist/u);
    configured.present.add('/opt/helper');
    await expect(configured.build.binary()).resolves.toBe('/opt/helper');
    for (const item of [noSwift, failing, configured]) await item.db.close();
  });
});
