import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TunnelLauncher } from '../../../src/exports/remoteContract';
import { createRemoteAccess, tailcatClientKey } from '../../../src/services/remoteAccess';
import { createRemoteAccessStoreAsync } from '../../../src/services/remoteAccessStore';
import { hostCrypto } from '../hostCrypto';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tailcat-access-'));
  let address = 0;
  const launches: (readonly string[])[] = [];
  const stop = vi.fn(async () => {});
  const launchTunnel = vi.fn<TunnelLauncher>(async ({ allow }) => {
    launches.push(allow ?? []);
    address += 1;
    return { ok: true, publicOrigin: `tc${String(address).repeat(30)}`, stop };
  });
  const forgetTailcatAddress = vi.fn(async () => {});
  const store = await createRemoteAccessStoreAsync(
    new NodeExecutionEnv({ cwd: stateDir }),
    { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess },
    BACKGROUND_CONTEXT,
  );
  const remote = createRemoteAccess({
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    store,
    launchTunnel,
    bindListener: async () => ({ port: 4912, close: async () => {}, tailcat: { origin: 'https://po.tailcat' } }),
    bundleTrust: () => ({ publicKey: 'bundle', revision: 1 }),
    attestHost: () => 'attestation',
    forgetTailcatAddress,
  });
  cleanups.push(async () => {
    await remote.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return { remote, store, launches, launchTunnel, forgetTailcatAddress, stop };
}

describe('Tailcat remote access', () => {
  it('exports the same X25519 key bytes as native JWK encoding, including CRLF PEM', () => {
    const pair = hostCrypto.generateKeyPairSync!('x25519');
    const key = tailcatClientKey({
      ...hostCrypto,
      generateKeyPairSync: () => ({
        privateKey: pair.privateKey.replaceAll('\n', '\r\n'),
        publicKey: pair.publicKey.replaceAll('\n', '\r\n'),
      }),
    });
    const d = createPrivateKey(pair.privateKey).export({ format: 'jwk' }).d!;
    const x = createPublicKey(pair.publicKey).export({ format: 'jwk' }).x!;
    expect(key.nodeKey).toBe('nodekey:' + Buffer.from(x, 'base64url').toString('hex'));
    expect(JSON.parse(key.privateKey)).toEqual({
      private_key: 'privkey:' + Buffer.from(d, 'base64url').toString('hex'),
      public_key: key.nodeKey,
      preshared_key: expect.stringMatching(/^psk:[a-f0-9]{64}$/u),
    });
  });

  it('starts with nobody allowed, admits the QR key once minted, and keeps the address out of state', async () => {
    const f = await fixture();
    expect(await f.remote.enable()).toEqual({ ok: true });
    expect(f.launches).toEqual([[]]);
    const minted = f.remote.mintPairing();
    expect(minted).toBeDefined();
    const fragment = new URLSearchParams(minted!.pairUrl.split('#')[1]);
    expect(fragment.get('tc')).toBe(`tc${'1'.repeat(30)}`);
    const identity = JSON.parse(fragment.get('tk')!) as Record<string, string>;
    expect(identity.private_key).toMatch(/^privkey:[0-9a-f]{64}$/u);
    await vi.waitFor(() => expect(f.launches).toHaveLength(2));
    expect(f.launches[1]).toEqual([identity.public_key]);
    // A second QR in the same window reuses the key, so the child is not restarted.
    f.remote.mintPairing();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(f.launches).toHaveLength(2);
    expect(JSON.stringify(f.remote.state(undefined, true))).not.toMatch(/tc1{30}|tc2{30}/u);
  });

  it('rotates by stopping, forgetting the key, and starting on a new address', async () => {
    const f = await fixture();
    await f.remote.enable();
    expect(await f.remote.rotateTailcatAddress()).toEqual({ ok: true });
    expect(f.forgetTailcatAddress).toHaveBeenCalledOnce();
    expect(f.launches).toHaveLength(2);
    const fragment = new URLSearchParams(f.remote.mintPairing()!.pairUrl.split('#')[1]);
    expect(fragment.get('tc')).toBe(`tc${'2'.repeat(30)}`);
  });

  it('drops a revoked device key from the allowlist, and turns off when the restart fails', async () => {
    const f = await fixture();
    const nodeKey = `nodekey:${'a'.repeat(64)}`;
    await f.store.saveTrustedDevice({
      id: 'phone',
      identityPublicKey: 'identity',
      stepUpPublicKey: 'step-up',
      label: 'Phone',
      platform: 'ios',
      createdAt: 1,
      lastSeenAt: 1,
      tailcatNodeKey: nodeKey,
    });
    await f.remote.enable();
    expect(f.launches).toEqual([[nodeKey]]);
    f.launchTunnel.mockResolvedValueOnce({ ok: false, failure: 'exited', message: 'tailcat stopped on its own.' });
    expect(await f.remote.revokeTrustedDevice('phone')).toBe(true);
    await vi.waitFor(() => expect(f.remote.state(undefined, true).status).toBe('failed'));
    // The cockpit reads the typed failure and transport instead of matching English text.
    expect(f.remote.state(undefined, true)).toMatchObject({ transport: 'tunnel', failure: 'exited' });
    expect(f.launches).toEqual([[nodeKey]]);
    expect(f.launchTunnel.mock.calls[1]![0].allow).toEqual([]);
    expect(f.remote.tunnelPort()).toBeUndefined();
  });

  it('keeps the child up long enough for the response that changed the allowlist to leave', async () => {
    const f = await fixture();
    await f.store.saveTrustedDevice({
      id: 'phone',
      identityPublicKey: 'identity',
      stepUpPublicKey: 'step-up',
      label: 'Phone',
      platform: 'ios',
      createdAt: 1,
      lastSeenAt: 1,
      tailcatNodeKey: `nodekey:${'a'.repeat(64)}`,
    });
    await f.remote.enable();
    expect(await f.remote.revokeTrustedDevice('phone')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.launches).toEqual([[`nodekey:${'a'.repeat(64)}`], []]));
    expect(f.stop).toHaveBeenCalledOnce();
  });
});
