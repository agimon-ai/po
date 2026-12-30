import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createTailcatPeers } from '../../../src/services/tailcatPeers';
import type { TailcatPeersOptions } from '../../../src/services/tailcatPeers/type';
import { hostCrypto } from '../hostCrypto';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const hostProcess = nodePlatform.hostProcess;

const ADDRESS = `tc${'A'.repeat(40)}`;

interface FakeChild extends EventEmitter {
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  args: string[];
  kill(signal: NodeJS.Signals): boolean;
}

function fakeSpawn(port: number | undefined): {
  children: FakeChild[];
  spawnProcess: NonNullable<TailcatPeersOptions['spawnProcess']>;
} {
  const children: FakeChild[] = [];
  const spawnProcess = ((_binary: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      args,
      kill(signal: NodeJS.Signals) {
        child.signalCode = signal;
        queueMicrotask(() => child.emit('exit', null, signal));
        return true;
      },
    }) as FakeChild;
    children.push(child);
    if (port !== undefined)
      setTimeout(() => child.stderr.write(`# forwarding 127.0.0.1:${String(port)} -> remote 127.0.0.1:80\n`), 1);
    else setTimeout(() => child.emit('exit', 1, null), 1);
    return child;
  }) as unknown as NonNullable<TailcatPeersOptions['spawnProcess']>;
  return { children, spawnProcess };
}

const dirs: string[] = [];
async function stateDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-tailcat-peers-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('createTailcatPeers', () => {
  it('writes a private client key, exposes a probed loopback origin and keeps the address out of notices', async () => {
    const notices: string[] = [];
    const { children, spawnProcess } = fakeSpawn(41234);
    const probed: string[] = [];
    const peers = createTailcatPeers({
      hostCrypto,
      fs,
      hostProcess,
      path: hostPath,
      stateDir: await stateDir(),
      binary: async () => '/bin/tailcat',
      onNotice: (message) => notices.push(message),
      spawnProcess,
      probe: async (origin) => {
        probed.push(origin);
      },
    });
    const nodeKey = await peers.nodeKey();
    expect(nodeKey).toMatch(/^nodekey:[0-9a-f]{64}$/u);
    expect(await peers.nodeKey()).toBe(nodeKey);

    expect(await peers.connect('host-b', ADDRESS)).toBe(true);
    expect(peers.origin('host-b')).toBe('http://127.0.0.1:41234');
    expect(probed).toEqual(['http://127.0.0.1:41234']);
    expect(children[0].args).toEqual(expect.arrayContaining(['forward', '--bind=127.0.0.1', ADDRESS, '0:80']));
    const keyArg = children[0].args.find((arg) => arg.startsWith('--key='))!.slice('--key='.length);
    expect((await fs.stat(keyArg)).mode & 0o777).toBe(0o600);

    // Same address: no restart. Peer leaves the roster: forward stops.
    expect(await peers.connect('host-b', ADDRESS)).toBe(true);
    expect(children).toHaveLength(1);
    peers.retain(new Set());
    expect(peers.origin('host-b')).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(children[0].signalCode).toBe('SIGTERM');
    expect(notices.join('\n')).not.toContain(ADDRESS);
    await peers.close();
  });

  it('exposes nothing when the forward never listens, the probe fails, the binary is missing or the address is malformed', async () => {
    const dead = createTailcatPeers({
      hostCrypto,
      fs,
      hostProcess,
      path: hostPath,
      stateDir: await stateDir(),
      binary: async () => '/bin/tailcat',
      spawnProcess: fakeSpawn(undefined).spawnProcess,
    });
    expect(await dead.connect('host-b', ADDRESS)).toBe(false);
    expect(dead.origin('host-b')).toBeUndefined();

    const unanswered = createTailcatPeers({
      hostCrypto,
      fs,
      hostProcess,
      path: hostPath,
      stateDir: await stateDir(),
      binary: async () => '/bin/tailcat',
      spawnProcess: fakeSpawn(41235).spawnProcess,
      probe: async () => {
        throw new Error('refused');
      },
    });
    expect(await unanswered.connect('host-b', ADDRESS)).toBe(false);
    expect(unanswered.origin('host-b')).toBeUndefined();

    const missing = createTailcatPeers({
      hostCrypto,
      path: hostPath,
      stateDir: await stateDir(),
      binary: async () => undefined,
    });
    expect(await missing.nodeKey()).toBeUndefined();
    expect(await missing.connect('host-b', ADDRESS)).toBe(false);
    expect(await missing.connect('host-b', 'not-an-address')).toBe(false);
    await Promise.all([dead.close(), unanswered.close(), missing.close()]);
  });
});
