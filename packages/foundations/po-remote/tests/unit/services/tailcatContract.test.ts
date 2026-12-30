import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import type { TunnelLauncher } from '../../../src/exports/remoteContract';
import { createRemoteAccess } from '../../../src/services/remoteAccess';
import { createRemoteAccessStoreAsync } from '../../../src/services/remoteAccessStore';
import { createTunnelLauncher } from '../../../src/services/tunnelProcess';
import { hostCrypto } from '../hostCrypto';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const hostProcess = nodePlatform.hostProcess;

// Live contract with the pinned tailcat binary and its public relays. Run with PO_TAILCAT=/path/to/tailcat.
const binary = process.env.PO_TAILCAT;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Forwards a local port to the address with the given client key, resolving the local origin. */
function forward(address: string, key: string): Promise<string> {
  const child: ChildProcess = spawn(binary!, ['forward', `--key=${key}`, address, '0:80'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  cleanups.push(() => void child.kill('SIGTERM'));
  return new Promise((resolve, reject) => {
    child.stderr?.on('data', (chunk: Buffer) => {
      const port = /forwarding 127\.0\.0\.1:(\d+)/u.exec(chunk.toString())?.[1];
      if (port !== undefined) resolve(`http://127.0.0.1:${port}`);
    });
    child.once('exit', (code) => reject(new Error(`tailcat forward exited ${String(code)}`)));
  });
}

async function reaches(origin: string): Promise<boolean> {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(15_000) });
    return (await response.text()) === 'po gateway';
  } catch {
    return false;
  }
}

describe.skipIf(binary === undefined)('tailcat binary contract', () => {
  it('admits the QR pairing key, refuses a stranger, and prints listenAddr on --json serve', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tailcat-contract-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const gateway: Server = createServer((_request, response) => response.end('po gateway'));
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => gateway.close(() => resolve())));
    const launcher = createTunnelLauncher({
      path: hostPath,
      fs: fsPromises,
      syncFs: fs,
      hostProcess,
      spawnProcess: spawn,
      tailcatPath: binary,
      stateDir: dir,
      onNotice: () => {},
    });
    const allows: (readonly string[])[] = [];
    const launchTunnel: TunnelLauncher = (input: Parameters<TunnelLauncher>[0]) => {
      allows.push(input.allow ?? []);
      return launcher(input);
    };
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: dir }),
        { path: hostPath, stateDir: dir, hostProcess },
        BACKGROUND_CONTEXT,
      ),
      launchTunnel,
      bindListener: async () => ({
        port: (gateway.address() as AddressInfo).port,
        close: async () => {},
        tailcat: { origin: 'https://po.tailcat' },
      }),
      bundleTrust: () => ({ publicKey: 'bundle', revision: 1 }),
      attestHost: () => 'attestation',
    });
    cleanups.push(() => remote.close());
    await remote.updateSettings({ tunnel: { kind: 'tailcat' } });
    expect(await remote.enable()).toEqual({ ok: true });
    expect(allows).toEqual([[]]);

    const fragment = new URLSearchParams(remote.mintPairing()!.pairUrl.split('#')[1]);
    const address = fragment.get('tc')!;
    expect(address).toMatch(/^tc[A-Za-z0-9_-]{20,}$/u);
    const keyFile = path.join(dir, 'phone.private.json');
    // `tk` is the C API identity bundle the phone loads; the CLI reads the same private key from its own file shape.
    const { private_key } = JSON.parse(fragment.get('tk')!) as { private_key: string };
    fs.writeFileSync(keyFile, JSON.stringify({ Private: private_key }), { mode: 0o600 });
    // The QR key lands through a restart, so the first dials may meet the old child.
    await expect.poll(() => allows.length, { timeout: 60_000 }).toBe(2);
    const phone = await forward(address, keyFile);
    await expect.poll(() => reaches(phone), { timeout: 90_000, interval: 2_000 }).toBe(true);
    expect(remote.state().status).toBe('on');
    expect(await reaches(await forward(address, 'new'))).toBe(false);
  }, 180_000);
});
