import { spawn } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUNDLE_MANIFEST_VERSION,
  type BundleManifest,
  NATIVE_COMPOSITION_MAX_BYTES,
  NATIVE_ENTRY_PATH,
  attestationBytes,
  canonicalManifest,
  digestFor,
  isBundleManifest,
  isSignedBundleManifest,
} from '@agimon-ai/po-web-security';
import { verifyAttestation, verifyBundleAsset, verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { verifyDeviceSignature } from '@agimon-ai/po-web-security/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBundleSigner } from '../src/services/bundleSigner';
import { NodeWebSecurityCryptoLive } from '../src/services/nodeHostCrypto';

let stateDir: string;
let assetsDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-state-'));
  assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-assets-'));
  fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><title>cockpit</title>');
  fs.mkdirSync(path.join(assetsDir, 'assets'));
  fs.writeFileSync(path.join(assetsDir, 'assets', 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(assetsDir, 'assets', 'app.js.map'), '{"version":3}');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(assetsDir, { recursive: true, force: true });
});

function manifest(assets: BundleManifest['assets']): BundleManifest {
  return { version: BUNDLE_MANIFEST_VERSION, revision: 1, builtAt: 5, assets };
}

function asset(assetPath = '/a.js') {
  return {
    path: assetPath,
    sha256: 'a'.repeat(64),
    byteLength: 1,
    contentType: 'text/javascript',
  };
}

describe('canonicalManifest', () => {
  it('is stable no matter what order the assets arrive in', () => {
    const a = manifest([asset('/b.js'), asset('/a.js')]);
    const b = manifest([...a.assets].reverse());
    expect(canonicalManifest(a)).toBe(canonicalManifest(b));
  });

  it('covers revision, digest, length, and content type', () => {
    const base = manifest([asset()]);
    expect(canonicalManifest({ ...base, revision: 2 })).not.toBe(canonicalManifest(base));
    expect(canonicalManifest(manifest([{ ...asset(), sha256: 'c'.repeat(64) }]))).not.toBe(canonicalManifest(base));
    expect(canonicalManifest(manifest([{ ...asset(), byteLength: 2 }]))).not.toBe(canonicalManifest(base));
    expect(canonicalManifest(manifest([{ ...asset(), contentType: 'application/javascript' }]))).not.toBe(
      canonicalManifest(base),
    );
  });
});

describe('strict manifest validation', () => {
  it('accepts only a complete v2 manifest and signed envelope', () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    expect(isBundleManifest(signed?.manifest)).toBe(true);
    expect(isSignedBundleManifest(signed)).toBe(true);
    expect(isSignedBundleManifest({ ...signed, extra: true })).toBe(false);
  });

  it.each([
    ['wrong version', { ...manifest([asset()]), version: 1 }],
    ['empty inventory', manifest([])],
    ['missing index', manifest([asset('/assets/app.js')])],
    ['non-finite timestamp', { ...manifest([asset()]), builtAt: Number.POSITIVE_INFINITY }],
    ['unsafe relative path', manifest([asset('a.js')])],
    ['unsafe traversal path', manifest([asset('/../a.js')])],
    ['unsafe encoded path separator', manifest([asset('/a\\b.js')])],
    ['duplicate path', manifest([asset(), asset()])],
    ['invalid byte length', manifest([{ ...asset(), byteLength: Number.NaN }])],
    ['invalid content type', manifest([{ ...asset(), contentType: 'text/html\nX: bad' }])],
    ['extra manifest field', { ...manifest([asset()]), extra: true }],
    ['extra asset field', { ...manifest([asset()]), assets: [{ ...asset(), extra: true }] }],
  ])('rejects %s', (_name, value) => {
    expect(isBundleManifest(value)).toBe(false);
  });
});

describe('the native profile', () => {
  const native = (overrides: Partial<ReturnType<typeof asset>> = {}) => ({ ...asset(NATIVE_ENTRY_PATH), ...overrides });

  it('accepts one or more top-level modules, and the web profile still requires /index.html', () => {
    expect(isBundleManifest(manifest([native()]), 'native')).toBe(true);
    expect(isBundleManifest(manifest([native({ byteLength: NATIVE_COMPOSITION_MAX_BYTES })]), 'native')).toBe(true);
    expect(isBundleManifest(manifest([asset('/a1b2.js'), asset('/c3d4.js')]), 'native')).toBe(true);
    expect(isBundleManifest(manifest([native()]))).toBe(false);
    expect(isBundleManifest(manifest([native()]), 'web')).toBe(false);
  });

  it.each([
    ['an index.html', manifest([asset('/index.html')])],
    ['an index.html beside the module', manifest([native(), asset('/index.html')])],
    ['a module beside a stylesheet', manifest([native(), asset('/chunk.css')])],
    ['a size over the cap', manifest([native({ byteLength: NATIVE_COMPOSITION_MAX_BYTES + 1 })])],
    [
      'one module over the cap',
      manifest([native(), asset('/b.js'), { ...asset('/c.js'), byteLength: NATIVE_COMPOSITION_MAX_BYTES + 1 }]),
    ],
    ['a wrong content type', manifest([native({ contentType: 'application/javascript' })])],
    ['a nested module', manifest([asset('/plugins/a.js')])],
    ['an app descriptor', manifest([native(), asset('/app.json')])],
  ])('rejects %s', (_name, value) => {
    expect(isBundleManifest(value, 'native')).toBe(false);
  });

  it('rejects a signed web manifest checked as native, so the two profiles never overlap', async () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    if (signed === undefined) throw new Error('nothing signed');
    expect(isBundleManifest(signed.manifest, 'native')).toBe(false);
    expect(isSignedBundleManifest(signed, 'native')).toBe(false);
    await expect(verifySignedBundleManifest(signed, signed.publicKey, 0, 'native')).resolves.toMatchObject({
      ok: false,
      failure: { code: 'invalid-envelope' },
    });
  });

  it('signs a native directory under the native profile and refuses it under the web profile', async () => {
    const nativeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-native-'));
    try {
      fs.writeFileSync(path.join(nativeDir, 'composition.js'), 'exports.plugins = [];');
      const signer = createBundleSigner(stateDir);
      const signed = signer.sign(nativeDir, 'native');
      if (signed === undefined) throw new Error('nothing signed');
      expect(signed.manifest.assets).toEqual([
        expect.objectContaining({ path: NATIVE_ENTRY_PATH, contentType: 'text/javascript' }),
      ]);
      await expect(verifySignedBundleManifest(signed, signed.publicKey, 0, 'native')).resolves.toEqual({
        ok: true,
        manifest: signed.manifest,
      });
      await expect(verifySignedBundleManifest(signed, signed.publicKey)).resolves.toMatchObject({
        ok: false,
        failure: { code: 'invalid-envelope' },
      });
      expect(() => signer.sign(nativeDir, 'web')).toThrow(/invalid web bundle manifest/u);
      expect(() => signer.sign(assetsDir, 'native')).toThrow(/invalid native bundle manifest/u);
    } finally {
      fs.rmSync(nativeDir, { recursive: true, force: true });
    }
  });
});

describe('attestations', () => {
  const tag = 'po/host-channel-key/v1';
  const fields = ['https://po.example', 'host-key', 'nonce'];

  it('encodes the tag, a newline, and the JSON field list', () => {
    expect(new TextDecoder().decode(attestationBytes(tag, fields))).toBe(`${tag}\n${JSON.stringify(fields)}`);
  });

  it.each([['1po/x/v1'], ['po/x/v0'], ['po/X/v1'], ['po/x'], ['2\n1']])('throws on the tag %j', (badTag) => {
    expect(() => attestationBytes(badTag, fields)).toThrow(/invalid attestation tag/u);
    expect(() => createBundleSigner(stateDir).attest(badTag, fields)).toThrow(/invalid attestation tag/u);
  });

  it('round-trips through WebCrypto and node:crypto, and binds the tag and every field', async () => {
    const signer = createBundleSigner(stateDir);
    const signature = signer.attest(tag, fields);
    await expect(verifyAttestation(signer.publicKey(), tag, fields, signature)).resolves.toBe(true);
    expect(verifyDeviceSignature(signer.publicKey(), tag, fields, signature, NodeWebSecurityCryptoLive)).toBe(true);
    await expect(verifyAttestation(signer.publicKey(), 'po/device-auth/v1', fields, signature)).resolves.toBe(false);
    await expect(verifyAttestation(signer.publicKey(), tag, [...fields, ''], signature)).resolves.toBe(false);
    expect(
      verifyDeviceSignature(
        signer.publicKey(),
        tag,
        ['https://po.example', 'host-key', 'other'],
        signature,
        NodeWebSecurityCryptoLive,
      ),
    ).toBe(false);
    expect(verifyDeviceSignature(signer.publicKey(), tag, fields, 'short', NodeWebSecurityCryptoLive)).toBe(false);
    expect(verifyDeviceSignature('not-a-key', tag, fields, signature, NodeWebSecurityCryptoLive)).toBe(false);
  });
});

describe('the bundle signer', () => {
  function writer(hold = false) {
    return spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import fs from 'node:fs';
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(specifier, context, next) {
        try { return next(specifier, context); }
        catch (error) {
          if (!specifier.startsWith('.')) throw error;
          try { return next(specifier + '.ts', context); }
          catch { return next(specifier + '/index.ts', context); }
        }
      } });
      const { createBundleSigner } = await import(${JSON.stringify(fileURLToPath(new URL('../src/services/bundleSigner/index.ts', import.meta.url)))});
      const read = fs.readFileSync;
      if (${hold}) fs.readFileSync = function(file, ...args) {
        if (file === ${JSON.stringify(path.join(stateDir, 'signing.json'))}) {
          process.send('locked');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return read.call(this, file, ...args);
      };
      const signed = createBundleSigner(${JSON.stringify(stateDir)}).sign(${JSON.stringify(assetsDir)});
      process.send({ publicKey: signed.publicKey, revision: signed.manifest.revision });
    `,
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
  }

  it('recovers after SIGKILL during a signing state operation without rotating the key', async () => {
    const first = createBundleSigner(stateDir).sign(assetsDir);
    const child = writer(true);
    try {
      expect((await once(child, 'message'))[0]).toBe('locked');
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      const recovered = createBundleSigner(stateDir).sign(assetsDir);
      expect(recovered?.publicKey).toBe(first?.publicKey);
      expect(recovered?.manifest.revision).toBe(2);
    } finally {
      child.kill('SIGKILL');
    }
  }, 10000);

  it('serializes simultaneous processes reserving revisions', async () => {
    const children = Array.from({ length: 4 }, () => writer());
    try {
      const results = await Promise.all(
        children.map(async (child) => {
          const exited = once(child, 'exit');
          const [result] = await once(child, 'message');
          expect((await exited)[0]).toBe(0);
          return result as { publicKey: string; revision: number };
        }),
      );
      expect(new Set(results.map((result) => result.publicKey)).size).toBe(1);
      expect(results.map((result) => result.revision).sort((left, right) => left - right)).toEqual([1, 2, 3, 4]);
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  });

  it('does not steal a live writer lock and can retry after that writer exits', async () => {
    const first = createBundleSigner(stateDir).sign(assetsDir);
    const child = writer(true);
    try {
      expect((await once(child, 'message'))[0]).toBe('locked');
      expect(() => createBundleSigner(stateDir)).toThrow(/locked|timed out/u);
      expect(JSON.parse(fs.readFileSync(path.join(stateDir, 'signing.json'), 'utf8'))).toMatchObject({
        publicKey: first?.publicKey,
        revision: 1,
      });
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      expect(createBundleSigner(stateDir).sign(assetsDir)?.manifest.revision).toBe(2);
    } finally {
      child.kill('SIGKILL');
    }
  }, 10000);

  it('refuses an ownerless legacy lock without deleting or modifying it', () => {
    const lockPath = path.join(stateDir, 'signing.lock');
    const descriptor = fs.openSync(lockPath, 'wx', 0o600);
    const before = fs.fstatSync(descriptor);
    try {
      expect(() => createBundleSigner(stateDir)).toThrow(/legacy or invalid.*stop all Po servers/u);
      expect(fs.statSync(lockPath).ino).toBe(before.ino);
      expect(fs.readFileSync(lockPath)).toHaveLength(0);
      expect(fs.existsSync(path.join(stateDir, 'signing.json'))).toBe(false);
    } finally {
      fs.closeSync(descriptor);
    }
  });

  it('refuses symbolic link locks without changing their target', () => {
    const target = path.join(assetsDir, 'index.html');
    const before = fs.readFileSync(target, 'utf8');
    fs.symlinkSync(target, path.join(stateDir, 'signing.lock'));
    expect(() => createBundleSigner(stateDir)).toThrow(/invalid bundle signing lock file/u);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    expect(fs.lstatSync(path.join(stateDir, 'signing.lock')).isSymbolicLink()).toBe(true);
  });

  it('keeps one private lock inode across operations', () => {
    const signer = createBundleSigner(stateDir);
    const lockPath = path.join(stateDir, 'signing.lock');
    const before = fs.statSync(lockPath);
    expect(before.mode & 0o777).toBe(0o600);
    signer.sign(assetsDir);
    signer.refresh(assetsDir);
    expect(fs.statSync(lockPath).ino).toBe(before.ino);
    expect(fs.readdirSync(stateDir).sort()).toEqual(['signing.json', 'signing.lock']);
  });

  it('releases the lock when the protected operation throws', () => {
    const key = createBundleSigner(stateDir).publicKey();
    const keyPath = path.join(stateDir, 'signing.json');
    const stored = fs.readFileSync(keyPath, 'utf8');
    fs.writeFileSync(keyPath, 'bad json');
    expect(() => createBundleSigner(stateDir)).toThrow();
    fs.writeFileSync(keyPath, stored);
    expect(createBundleSigner(stateDir).publicKey()).toBe(key);
  });

  it('produces a v2 signature WebCrypto accepts', async () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    if (signed === undefined) throw new Error('nothing signed');
    await expect(verifySignedBundleManifest(signed, signed.publicKey)).resolves.toEqual({
      ok: true,
      manifest: signed.manifest,
    });
  });

  it('records every servable file with byte length and content type, and skips source maps', () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    expect(signed?.manifest.assets).toEqual([
      expect.objectContaining({ path: '/assets/app.js', byteLength: 14, contentType: 'text/javascript' }),
      expect.objectContaining({ path: '/index.html', byteLength: 37, contentType: 'text/html' }),
    ]);
  });

  it('refreshes explicitly and persists monotonic revisions across restarts', () => {
    const signer = createBundleSigner(stateDir);
    const first = signer.sign(assetsDir);
    expect(signer.sign(assetsDir)).toBe(first);
    fs.writeFileSync(path.join(assetsDir, 'index.html'), 'changed');
    const second = signer.refresh(assetsDir);
    signer.invalidate(assetsDir);
    const third = createBundleSigner(stateDir).sign(assetsDir);
    expect([first?.manifest.revision, second?.manifest.revision, third?.manifest.revision]).toEqual([1, 2, 3]);
    expect(second?.manifest.assets.find((entry) => entry.path === '/index.html')?.byteLength).toBe(7);
  });

  it('keeps valid legacy keys while migrating state to an owner-only atomic revision record', () => {
    const firstKey = createBundleSigner(stateDir).publicKey();
    const keyPath = path.join(stateDir, 'signing.json');
    const stored = JSON.parse(fs.readFileSync(keyPath, 'utf8')) as Record<string, unknown>;
    delete stored.revision;
    fs.writeFileSync(keyPath, JSON.stringify(stored), { mode: 0o666 });
    expect(createBundleSigner(stateDir).publicKey()).toBe(firstKey);
    expect(JSON.parse(fs.readFileSync(keyPath, 'utf8'))).toMatchObject({ revision: 0, publicKey: firstKey });
    expect(fs.statSync(keyPath).mode & 0o077).toBe(0);
    expect(fs.statSync(stateDir).mode & 0o077).toBe(0);
  });

  it('fails closed rather than silently rotating malformed key state', () => {
    const keyPath = path.join(stateDir, 'signing.json');
    fs.writeFileSync(keyPath, '{"privateKey":"bad","publicKey":"bad","revision":9}');
    expect(() => createBundleSigner(stateDir)).toThrow(/invalid bundle signing private key/u);
    expect(fs.readFileSync(keyPath, 'utf8')).toContain('"revision":9');
  });

  it('fails closed when the asset walk encounters a symbolic link', () => {
    fs.symlinkSync(path.join(assetsDir, 'index.html'), path.join(assetsDir, 'linked.html'));
    expect(() => createBundleSigner(stateDir).sign(assetsDir)).toThrow(/symbolic link/u);
  });

  it('reports nothing to sign rather than signing an empty inventory', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-empty-'));
    expect(createBundleSigner(stateDir).sign(empty)).toBeUndefined();
    fs.rmSync(empty, { recursive: true, force: true });
  });

  it('finds a digest by path', () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    if (signed === undefined) throw new Error('nothing signed');
    expect(digestFor(signed.manifest, '/index.html')).toMatch(/^[0-9a-f]{64}$/u);
    expect(digestFor(signed.manifest, '/nope.js')).toBeUndefined();
  });
});

describe('browser verification failures', () => {
  it('types trust, replay, signature, and envelope failures', async () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    if (signed === undefined) throw new Error('nothing signed');
    await expect(verifySignedBundleManifest(signed, 'not-the-key')).resolves.toMatchObject({
      ok: false,
      failure: { code: 'untrusted-public-key' },
    });
    await expect(verifySignedBundleManifest(signed, signed.publicKey, signed.manifest.revision)).resolves.toEqual({
      ok: true,
      manifest: signed.manifest,
    });
    await expect(
      verifySignedBundleManifest(signed, signed.publicKey, signed.manifest.revision + 1),
    ).resolves.toMatchObject({
      ok: false,
      failure: { code: 'stale-revision' },
    });
    await expect(
      verifySignedBundleManifest(
        { ...signed, manifest: { ...signed.manifest, builtAt: signed.manifest.builtAt + 1 } },
        signed.publicKey,
      ),
    ).resolves.toMatchObject({ ok: false, failure: { code: 'invalid-signature' } });
    await expect(verifySignedBundleManifest({ ...signed, extra: true }, signed.publicKey)).resolves.toMatchObject({
      ok: false,
      failure: { code: 'invalid-envelope' },
    });
  });

  it('verifies response bytes, length, and digest', async () => {
    const signed = createBundleSigner(stateDir).sign(assetsDir);
    if (signed === undefined) throw new Error('nothing signed');
    const bytes = fs.readFileSync(path.join(assetsDir, 'index.html'));
    const body = Uint8Array.from(bytes).buffer;
    await expect(verifyBundleAsset(signed.manifest, '/index.html', body)).resolves.toEqual({ ok: true });
    const tampered = Uint8Array.from(bytes);
    tampered[0] = 0;
    await expect(verifyBundleAsset(signed.manifest, '/index.html', tampered.buffer)).resolves.toMatchObject({
      ok: false,
      failure: { code: 'digest-mismatch' },
    });
  });
});
