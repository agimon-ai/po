import { channelFromSecret, verifyBundleAsset, verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { Result, Schema } from 'effect';

import { evaluateComposition } from '../compositionLoader';

const encodeId = Schema.encodeResult(Schema.fromJsonString(Schema.String));
export interface RuntimeFixture {
  source: string;
  publicKey: string;
  signed: unknown;
  clientPrivateJwk: JsonWebKey;
  hostPublicKey: string;
  expectedSecret: string;
  serverEnvelope: unknown;
}

function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  const standard = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Server-generated public fixtures. Success here is a provider check, not a live-device session. */
export async function verifyRuntimeProof(fixture: RuntimeFixture): Promise<void> {
  for (const id of ['node:fs', 'react-native/private', 'toString', '__proto__']) {
    let rejected = false;
    try {
      evaluateComposition(`require(${Result.getOrThrow(encodeId(id))})`, {});
    } catch (error) {
      rejected = error instanceof Error && error.message === `Unsupported composition import: ${id}`;
    }
    if (!rejected) throw new Error(`Unsupported import proof failed: ${id}`);
  }
  const verified = await verifySignedBundleManifest(fixture.signed, fixture.publicKey, 0, 'native');
  if (!verified.ok) throw new Error(`Signature proof failed: ${verified.failure.code}`);
  const bytes = new TextEncoder().encode(fixture.source);
  const asset = await verifyBundleAsset(verified.manifest, '/composition.js', bytes.buffer as ArrayBuffer);
  if (!asset.ok) throw new Error(`Asset proof failed: ${asset.failure.code}`);

  const privateKey = await crypto.subtle.importKey(
    'jwk',
    fixture.clientPrivateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  const peerKey = await crypto.subtle.importKey(
    'raw',
    base64Bytes(fixture.hostPublicKey),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256);
  const expected = base64Bytes(fixture.expectedSecret);
  if (
    !new Uint8Array(secret).every((byte, index) => byte === expected[index]) ||
    secret.byteLength !== expected.length
  ) {
    throw new Error('P-256 secret does not match the server fixture.');
  }
  const client = await channelFromSecret(secret, 'c2s', new Uint8Array([1, 2, 3, 4]));
  const opened = await client.open(fixture.serverEnvelope);
  if (!opened.ok || new TextDecoder().decode(opened.plaintext) !== 'Po native server interop') {
    throw new Error('HKDF/AES-GCM server fixture could not be opened.');
  }
  const replay = await client.open(fixture.serverEnvelope);
  if (replay.ok) throw new Error('Replayed fixture was accepted.');

  const sealed = await client.seal(new TextEncoder().encode('Po native client interop'));
  if (!sealed.ok) throw new Error('Client encryption failed.');
  const peer = await channelFromSecret(secret, 's2c', new Uint8Array([5, 6, 7, 8]));
  const roundtrip = await peer.open(sealed.envelope);
  if (!roundtrip.ok || new TextDecoder().decode(roundtrip.plaintext) !== 'Po native client interop') {
    throw new Error('Client encryption roundtrip failed.');
  }
}
