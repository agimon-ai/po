import { createHash, generateKeyPairSync, sign, webcrypto } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  verifyAttestation,
  verifyBundleAsset,
  verifySignedBundleManifest,
} from '../../../src/services/browserBundleVerifier';
import { publicKeyOf } from '../../../src/services/bundleSigner';
import { verifyDeviceSignature } from '../../../src/services/deviceSignature';
import {
  attestationBytes,
  BUNDLE_MANIFEST_VERSION,
  canonicalManifest,
  digestFor,
  isBundleManifest,
  isSignedBundleManifest,
  NATIVE_COMPOSITION_MAX_BYTES,
  NATIVE_ENTRY_PATH,
  type BundleManifest,
  type SignedBundleManifest,
} from '../../../src/types/bundleManifest';
import { NodeTestWebSecurityCryptoLive } from '../support/nodeCryptoBinding';

function makeManifest(assets: BundleManifest['assets']): BundleManifest {
  return { version: BUNDLE_MANIFEST_VERSION, revision: 1, builtAt: 5, assets };
}

function makeAsset(assetPath = '/a.js') {
  return {
    path: assetPath,
    sha256: 'a'.repeat(64),
    byteLength: 1,
    contentType: 'text/javascript',
  };
}

function signFixture(manifest: BundleManifest): { signed: SignedBundleManifest; privateKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeySpki = publicKeyOf(privateKeyPem, NodeTestWebSecurityCryptoLive);
  const signature = sign('sha256', Buffer.from(canonicalManifest(manifest)), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  expect(publicKeySpki).toBe(
    Buffer.from(publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url'),
  );
  return { signed: { manifest, publicKey: publicKeySpki, signature }, privateKeyPem };
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
});

describe('bundle manifest validation and verification', () => {
  it('canonicalizes manifests deterministically across order, revision, digest, length, and content type', () => {
    const a = makeManifest([makeAsset('/b.js'), makeAsset('/a.js')]);
    const b = makeManifest([...a.assets].reverse());
    expect(canonicalManifest(a)).toBe(canonicalManifest(b));
    expect(canonicalManifest({ ...a, revision: 2 })).not.toBe(canonicalManifest(a));
    expect(canonicalManifest(makeManifest([{ ...makeAsset(), sha256: 'c'.repeat(64) }]))).not.toBe(
      canonicalManifest(makeManifest([makeAsset()])),
    );
    expect(canonicalManifest(makeManifest([{ ...makeAsset(), byteLength: 2 }]))).not.toBe(
      canonicalManifest(makeManifest([makeAsset()])),
    );
    expect(canonicalManifest(makeManifest([{ ...makeAsset(), contentType: 'application/javascript' }]))).not.toBe(
      canonicalManifest(makeManifest([makeAsset()])),
    );
  });

  it.each([
    ['wrong version', { ...makeManifest([makeAsset('/index.html')]), version: 1 }],
    ['empty inventory', makeManifest([])],
    ['missing index', makeManifest([makeAsset('/assets/app.js')])],
    ['non-finite timestamp', { ...makeManifest([makeAsset('/index.html')]), builtAt: Number.POSITIVE_INFINITY }],
    ['unsafe relative path', makeManifest([makeAsset('a.js')])],
    ['unsafe traversal path', makeManifest([makeAsset('/../a.js')])],
    ['unsafe encoded path separator', makeManifest([makeAsset('/a\\b.js')])],
    ['duplicate path', makeManifest([makeAsset('/index.html'), makeAsset('/index.html')])],
    ['invalid byte length', makeManifest([{ ...makeAsset('/index.html'), byteLength: Number.NaN }])],
    ['invalid content type', makeManifest([{ ...makeAsset('/index.html'), contentType: 'text/html\nX: bad' }])],
    ['extra manifest field', { ...makeManifest([makeAsset('/index.html')]), extra: true }],
    [
      'extra asset field',
      { ...makeManifest([makeAsset('/index.html')]), assets: [{ ...makeAsset('/index.html'), extra: true }] },
    ],
  ])('rejects invalid web manifest: %s', (_name, value) => {
    expect(isBundleManifest(value)).toBe(false);
  });

  it('validates native profile rules and separates web vs native envelopes', async () => {
    const nativeAsset = makeAsset(NATIVE_ENTRY_PATH);
    expect(isBundleManifest(makeManifest([nativeAsset]), 'native')).toBe(true);
    expect(
      isBundleManifest(makeManifest([{ ...nativeAsset, byteLength: NATIVE_COMPOSITION_MAX_BYTES }]), 'native'),
    ).toBe(true);
    expect(isBundleManifest(makeManifest([nativeAsset]), 'web')).toBe(false);
    expect(
      isBundleManifest(makeManifest([{ ...nativeAsset, byteLength: NATIVE_COMPOSITION_MAX_BYTES + 1 }]), 'native'),
    ).toBe(false);
    expect(isBundleManifest(makeManifest([makeAsset('/index.html')]), 'native')).toBe(false);
    expect(isBundleManifest(makeManifest([makeAsset('/plugins/a.js')]), 'native')).toBe(false);

    const { signed } = signFixture(makeManifest([nativeAsset]));
    expect(isSignedBundleManifest(signed, 'native')).toBe(true);
    expect(isSignedBundleManifest(signed, 'web')).toBe(false);
    await expect(verifySignedBundleManifest(signed, signed.publicKey, 0, 'native')).resolves.toEqual({
      ok: true,
      manifest: signed.manifest,
    });
    await expect(verifySignedBundleManifest(signed, signed.publicKey, 0, 'web')).resolves.toMatchObject({
      ok: false,
      failure: { code: 'invalid-envelope' },
    });
  });

  it('verifies web manifest signatures, failure modes, and asset digests', async () => {
    const body = Buffer.from('<!doctype html><title>po</title>');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const manifest = makeManifest([
      { path: '/index.html', sha256, byteLength: body.byteLength, contentType: 'text/html' },
    ]);
    const { signed } = signFixture(manifest);

    expect(digestFor(manifest, '/index.html')).toBe(sha256);
    expect(digestFor(manifest, '/missing.js')).toBeUndefined();
    await expect(verifySignedBundleManifest(signed, signed.publicKey)).resolves.toEqual({ ok: true, manifest });
    await expect(verifySignedBundleManifest(signed, 'not-the-key')).resolves.toMatchObject({
      ok: false,
      failure: { code: 'untrusted-public-key' },
    });
    await expect(verifySignedBundleManifest(signed, signed.publicKey, manifest.revision + 1)).resolves.toMatchObject({
      ok: false,
      failure: { code: 'stale-revision' },
    });
    await expect(
      verifySignedBundleManifest(
        { ...signed, manifest: { ...manifest, builtAt: manifest.builtAt + 1 } },
        signed.publicKey,
      ),
    ).resolves.toMatchObject({ ok: false, failure: { code: 'invalid-signature' } });

    await expect(verifyBundleAsset(manifest, '/index.html', Uint8Array.from(body).buffer)).resolves.toEqual({
      ok: true,
    });
    const tampered = Uint8Array.from(body);
    tampered[0] = 0;
    await expect(verifyBundleAsset(manifest, '/index.html', tampered.buffer)).resolves.toMatchObject({
      ok: false,
      failure: { code: 'digest-mismatch' },
    });
  });

  it('verifies attestations via WebCrypto and node:crypto and rejects malformed tags', async () => {
    const tag = 'po/host-channel-key/v1';
    const fields = ['https://po.example', 'host-key', 'nonce'];
    expect(new TextDecoder().decode(attestationBytes(tag, fields))).toBe(`${tag}\n${JSON.stringify(fields)}`);
    expect(() => attestationBytes('1po/x/v1', fields)).toThrow(/invalid attestation tag/u);

    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url');
    const signature = sign('sha256', Buffer.from(attestationBytes(tag, fields)), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');

    await expect(verifyAttestation(spki, tag, fields, signature)).resolves.toBe(true);
    expect(verifyDeviceSignature(spki, tag, fields, signature, NodeTestWebSecurityCryptoLive)).toBe(true);
    await expect(verifyAttestation(spki, 'po/device-auth/v1', fields, signature)).resolves.toBe(false);
    expect(verifyDeviceSignature(spki, tag, ['other'], signature, NodeTestWebSecurityCryptoLive)).toBe(false);
    expect(verifyDeviceSignature('not-a-key', tag, fields, signature, NodeTestWebSecurityCryptoLive)).toBe(false);
  });
});
