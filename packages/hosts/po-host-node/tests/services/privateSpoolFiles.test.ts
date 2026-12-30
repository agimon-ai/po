import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { HostRuntime, WorkerThreads } from '@agimon-ai/po-contract';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { createNodePlatform, createNodePlatformBaseLayer } from '../../src/services/nodePlatform';
import { nodePrivateSpoolFiles } from '../../src/services/privateSpoolFiles';

const isPosix = process.platform !== 'win32';
const roots: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-private-spool-test-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('nodePrivateSpoolFiles native reference conformance', () => {
  it('matches native path.join and path.parse().name', () => {
    expect(nodePrivateSpoolFiles.join('a', 'b', 'turn.pcm')).toBe(path.join('a', 'b', 'turn.pcm'));
    expect(nodePrivateSpoolFiles.parseName(path.join('dir', 'revision-1.wav'))).toBe(
      path.parse(path.join('dir', 'revision-1.wav')).name,
    );
  });

  it('creates private directories, temp directories, and lists only subdirectories', () => {
    const root = tempRoot();
    const nested = path.join(root, 'nested', 'spool');
    nodePrivateSpoolFiles.ensurePrivateDirectory(nested);
    expect(nodePrivateSpoolFiles.exists(nested)).toBe(true);
    if (isPosix) expect(fs.statSync(nested).mode & 0o777).toBe(0o700);

    const turnDir = nodePrivateSpoolFiles.createPrivateTempDirectory('turn-', nested);
    expect(path.dirname(turnDir)).toBe(nested);
    expect(path.basename(turnDir).startsWith('turn-')).toBe(true);
    if (isPosix) expect(fs.statSync(turnDir).mode & 0o777).toBe(0o700);

    const probeDir = nodePrivateSpoolFiles.createPrivateTempDirectory('po-voice-barge-in-');
    roots.push(probeDir);
    expect(path.dirname(probeDir)).toBe(os.tmpdir());
    if (isPosix) expect(fs.statSync(probeDir).mode & 0o777).toBe(0o700);

    fs.writeFileSync(path.join(nested, 'ignore-me.txt'), 'not a dir');
    expect(nodePrivateSpoolFiles.listSubdirectories(nested)).toEqual([path.basename(turnDir)]);
    expect(nodePrivateSpoolFiles.listSubdirectories(path.join(root, 'does-not-exist'))).toEqual([]);
  });

  it('writes private files, replaces atomically, appends durably, stats, truncates, chmods, and removes', () => {
    const root = tempRoot();
    const pcmPath = path.join(root, 'turn.pcm');
    const manifestPath = path.join(root, 'manifest.json');

    nodePrivateSpoolFiles.writePrivateFile(pcmPath, new Uint8Array(0));
    expect(nodePrivateSpoolFiles.statFile(pcmPath)).toEqual({ size: 0, isFile: true });
    if (isPosix) expect(fs.statSync(pcmPath).mode & 0o777).toBe(0o600);

    nodePrivateSpoolFiles.appendPrivateDurable(pcmPath, new Uint8Array([1, 2, 3, 4]));
    nodePrivateSpoolFiles.appendPrivateDurable(pcmPath, new Uint8Array([5, 6]));
    expect(Array.from(nodePrivateSpoolFiles.readBytes(pcmPath))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(nodePrivateSpoolFiles.statFile(pcmPath).size).toBe(6);

    nodePrivateSpoolFiles.truncate(pcmPath, 4);
    expect(Array.from(nodePrivateSpoolFiles.readBytes(pcmPath))).toEqual([1, 2, 3, 4]);

    nodePrivateSpoolFiles.writePrivateAtomic(manifestPath, '{"version":1}\n');
    expect(nodePrivateSpoolFiles.readUtf8(manifestPath)).toBe('{"version":1}\n');
    expect(fs.existsSync(`${manifestPath}.tmp`)).toBe(false);
    if (isPosix) expect(fs.statSync(manifestPath).mode & 0o777).toBe(0o600);

    if (isPosix) {
      fs.chmodSync(root, 0o755);
      fs.chmodSync(pcmPath, 0o644);
      nodePrivateSpoolFiles.chmodPrivateDirectory(root);
      nodePrivateSpoolFiles.chmodPrivateFile(pcmPath);
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(pcmPath).mode & 0o777).toBe(0o600);
    }

    nodePrivateSpoolFiles.removeDirectory(root);
    expect(nodePrivateSpoolFiles.exists(root)).toBe(false);
    expect(() => nodePrivateSpoolFiles.removeDirectory(root)).not.toThrow();
  });

  it('binds privateSpoolFiles on createNodePlatform and HostRuntime layer', async () => {
    expect(createNodePlatform().privateSpoolFiles).toBe(nodePrivateSpoolFiles);
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, createNodePlatformBaseLayer()));
    expect(runtime.privateSpoolFiles).toBe(nodePrivateSpoolFiles);
  });

  it('starts an admitted voice worker module with nodePrivateSpoolFiles and optional mediaPort', async () => {
    const root = tempRoot();
    const modulePath = path.join(root, 'voiceWorkerFixture.mjs');
    const spoolFile = path.join(root, 'probe.txt');
    fs.writeFileSync(
      modulePath,
      [
        'export function startVoiceWorkerThread({ port, environment, mediaPort, spoolFiles, moduleLoader, path, fileURLToPath }) {',
        "  spoolFiles.writePrivateAtomic(environment.SPOOL_FILE, 'worker-ok');",
        "  mediaPort?.on('message', (msg) => mediaPort.postMessage({ echoed: msg }));",
        "  port.postMessage({ kind: 'booted', readBack: spoolFiles.readUtf8(environment.SPOOL_FILE), hasMedia: Boolean(mediaPort), hasModuleLoader: typeof moduleLoader?.createRequire === 'function', hasPath: typeof path?.join === 'function', hasFileURLToPath: typeof fileURLToPath === 'function' });",
        '}',
      ].join('\n'),
    );
    const workerThreads = await Effect.runPromise(Effect.provide(WorkerThreads, createNodePlatformBaseLayer()));
    expect(() =>
      workerThreads.startVoiceWorker!({
        moduleUrl: 'https://example.invalid/voiceWorker.mjs',
        environment: {},
      }),
    ).toThrow();

    const handle = workerThreads.startVoiceWorker!({
      moduleUrl: pathToFileURL(modulePath).href,
      environment: { SPOOL_FILE: spoolFile },
      withMediaChannel: true,
    });
    try {
      const booted = await new Promise<unknown>((resolve, reject) => {
        handle.on('message', resolve);
        handle.on('error', reject);
      });
      expect(booted).toEqual({
        kind: 'booted',
        readBack: 'worker-ok',
        hasMedia: true,
        hasModuleLoader: true,
        hasPath: true,
        hasFileURLToPath: true,
      });
      expect(handle.mediaPort).toBeDefined();
      const mediaEcho = await new Promise<unknown>((resolve) => {
        handle.mediaPort!.on('message', resolve);
        handle.mediaPort!.postMessage('ping');
      });
      expect(mediaEcho).toEqual({ echoed: 'ping' });
    } finally {
      handle.mediaPort?.close();
      await handle.terminate();
    }
  });
});
