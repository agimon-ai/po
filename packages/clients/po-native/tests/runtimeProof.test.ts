import { createECDH, webcrypto } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { createBundleSigner } from '@agimon-ai/po-host-node/bundleSigner';
import { verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { createHostHandshake } from '@agimon-ai/po-web-security/node';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import * as compositionLoader from '../src/services/compositionLoader';
import { verifyRuntimeProof } from '../src/services/runtimeProof';

let fixture: Awaited<ReturnType<typeof buildRuntimeFixture>>;

async function buildRuntimeFixture() {
  const source = 'exports.ProofCounter = function ProofCounter() { return null; };';
  const state = await mkdtemp(join(tmpdir(), 'po-native-proof-'));
  try {
    const signer = createBundleSigner(state, (message) => {
      throw new Error(message);
    });
    const assets = join(state, 'assets');
    await mkdir(assets);
    await writeFile(join(assets, 'composition.js'), source);
    const signed = signer.sign(assets, 'native');
    if (!signed) throw new Error('Proof signing failed.');
    const client = createECDH('prime256v1');
    client.generateKeys();
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const channel = host.accept(client.getPublicKey().toString('base64url'));
    if (!channel) throw new Error('Server fixture handshake failed.');
    const sealed = channel.seal(Buffer.from('Po native server interop'));
    if (!sealed.ok) throw new Error('Server fixture sealing failed.');
    const point = client.getPublicKey();
    return {
      source,
      publicKey: signer.publicKey(),
      signed,
      clientPrivateJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
        d: client.getPrivateKey().toString('base64url'),
      },
      hostPublicKey: host.publicKey,
      expectedSecret: client.computeSecret(Buffer.from(host.publicKey, 'base64url')).toString('base64url'),
      serverEnvelope: sealed.envelope,
    };
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  vi.stubGlobal('crypto', webcrypto);
  fixture = await buildRuntimeFixture();
});

describe('server fixture interoperability', () => {
  it('verifies P1363 signature, SHA-256, ECDH, HKDF, GCM and replay rejection', async () => {
    await expect(verifyRuntimeProof(fixture)).resolves.toBeUndefined();
  });

  it('signs the fixture under the native profile with one executable', async () => {
    const native = await verifySignedBundleManifest(fixture.signed, fixture.publicKey, 0, 'native');
    expect(native.ok).toBe(true);
    if (native.ok) expect(native.manifest.assets.map((asset) => asset.path)).toEqual(['/composition.js']);
    expect((await verifySignedBundleManifest(fixture.signed, fixture.publicKey, 0, 'web')).ok).toBe(false);
  });

  it('fails the runtime proof if the loader accepts an unsupported import', async () => {
    const loader = vi.spyOn(compositionLoader, 'evaluateComposition').mockReturnValue({});
    try {
      await expect(verifyRuntimeProof(fixture)).rejects.toThrow('Unsupported import proof failed: node:fs');
    } finally {
      loader.mockRestore();
    }
  });
  it('refuses source corruption and a substituted signer', async () => {
    await expect(verifyRuntimeProof({ ...fixture, source: `${fixture.source} ` })).rejects.toThrow(
      'Asset proof failed',
    );
    await expect(verifyRuntimeProof({ ...fixture, publicKey: 'untrusted' })).rejects.toThrow('untrusted-public-key');
  });

  it('detects the wrong ECDH secret and tampered ciphertext', async () => {
    await expect(verifyRuntimeProof({ ...fixture, expectedSecret: 'AAAA' })).rejects.toThrow('secret does not match');
    const serverEnvelope = { ...fixture.serverEnvelope, c: 'AAAA' };
    await expect(verifyRuntimeProof({ ...fixture, serverEnvelope })).rejects.toThrow(
      'server fixture could not be opened',
    );
  });
});
