import { createHash, createHmac, generateKeyPairSync, hkdfSync, verify } from 'node:crypto';

import {
  AsyncContext,
  HostCrypto,
  HostNetwork,
  HostProcess,
  HostTelemetry,
  HostTerminal,
  ModuleLoader,
  RuntimeMetrics,
  WorkerThreads,
} from '@agimon-ai/po-contract';
import { Context, Effect, Layer } from 'effect';
import { expect, test } from 'vitest';

import { CloudflarePlatformLive, type DurableObjectPlatformOptions } from '../src/composition/platform';
import { fileFixture } from './support/fileFixture';

function activation() {
  const { storage, database } = fileFixture();
  try {
    const layer = CloudflarePlatformLive({
      storage: storage as DurableObjectPlatformOptions['storage'],
      objectId: 'test',
    });
    return Effect.runSync(Effect.scoped(Layer.build(layer)));
  } finally {
    database.close();
  }
}

test('the Worker activation omits Node-only capabilities and dispatch telemetry', () => {
  const services = activation();
  const host = Context.get(services, HostProcess);
  expect(host).toEqual({ pid: 1, platform: 'edge', cwd: expect.any(Function) });
  expect(host.cwd()).toBe('/workspace');
  for (const tag of [HostNetwork, WorkerThreads, ModuleLoader, RuntimeMetrics, HostTerminal, HostTelemetry]) {
    expect(services.mapUnsafe.has(tag.key)).toBe(false);
  }
});

test('Worker async context isolates concurrent calls', async () => {
  const carrier = Context.get(activation(), AsyncContext).create<string>();
  const read = (value: string) =>
    carrier.run(value, async () => {
      await Promise.resolve();
      return carrier.current();
    });
  expect(await Promise.all([read('one'), read('two')])).toEqual(['one', 'two']);
  expect(carrier.current()).toBeUndefined();
});

test('Worker async context bind propagates captured context and isolates callers', async () => {
  const asyncContext = Context.get(activation(), AsyncContext);
  expect(asyncContext.bind).toBeTypeOf('function');
  const carrier = asyncContext.create<string>();

  const capture = (value: string) =>
    carrier.run(value, () =>
      asyncContext.bind!(async (tag: string) => {
        await Promise.resolve();
        return `${carrier.current()}:${tag}`;
      }),
    );

  const boundAlpha = capture('alpha');
  const boundBeta = capture('beta');

  expect(carrier.current()).toBeUndefined();
  expect(await Promise.all([boundAlpha('1'), boundBeta('2')])).toEqual(['alpha:1', 'beta:2']);
  expect(carrier.current()).toBeUndefined();

  const callerResult = await carrier.run('caller', async () => {
    const boundValue = await boundAlpha('inside-caller');
    return { boundValue, callerAfter: carrier.current() };
  });
  expect(callerResult).toEqual({ boundValue: 'alpha:inside-caller', callerAfter: 'caller' });
  expect(carrier.current()).toBeUndefined();
});

test('Worker crypto only accepts canonical DER P-256 SPKI public keys', () => {
  const host = Context.get(activation(), HostCrypto);
  const encoding = { format: 'der', type: 'spki' } as const;
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = new Uint8Array(pair.publicKey.export(encoding));
  expect(host.isP256Spki(der)).toBe(true);
  expect(host.isP256Spki(der.slice(0, -1))).toBe(false);
  expect(host.isP256Spki(Uint8Array.of(...der, 0))).toBe(false);
  expect(host.isP256Spki(der.slice().fill(0, -64))).toBe(false);
  expect(host.isP256Spki(pair.privateKey.export({ format: 'der', type: 'pkcs8' }))).toBe(false);
  const otherCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  expect(host.isP256Spki(otherCurve.publicKey.export(encoding))).toBe(false);
  expect(host.isP256Spki(generateKeyPairSync('ed25519').publicKey.export(encoding))).toBe(false);
});

test('Worker crypto supports authenticated encryption, hashing and key operations without X.509', () => {
  const crypto = Context.get(activation(), HostCrypto);
  expect(crypto.parseX509).toBeUndefined();
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const data = Uint8Array.of(1, 2, 3);
  expect(crypto.sha256Sync!(data)).toEqual(createHash('sha256').update(data).digest());
  expect(crypto.hmacSha256Sync!(key, data)).toEqual(createHmac('sha256', key).update(data).digest());
  expect(crypto.hkdfSync!('sha256', key, iv, data, 32)).toEqual(new Uint8Array(hkdfSync('sha256', key, iv, data, 32)));
  const sealed = crypto.cipheriv!('encrypt', key, iv, data, data);
  expect(sealed.length).toBe(data.length + 16);
  expect(crypto.timingSafeEqual(crypto.cipheriv!('decrypt', key, iv, sealed, data), data)).toBe(true);
  expect(() => crypto.cipheriv!('decrypt', key, iv, sealed, iv)).toThrow();
  const a = crypto.ecdh!('prime256v1');
  const b = crypto.ecdh!('prime256v1');
  expect(a.computeSecret(b.publicKey)).toEqual(b.computeSecret(a.publicKey));
  const pair = crypto.generateKeyPairSync!('prime256v1');
  const signature = crypto.signSync!('sha256', data, pair.privateKey, 'ieee-p1363');
  expect(verify('sha256', data, { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true);
  expect(crypto.verifySync!('sha256', data, pair.publicKey, signature, 'ieee-p1363')).toBe(true);
});
