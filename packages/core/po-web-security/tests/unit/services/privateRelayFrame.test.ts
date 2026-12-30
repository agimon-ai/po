import { describe, expect, it } from 'vitest';

import { connectSealedChannel } from '../../../src/services/browserSealedChannel';
import { createHostHandshake } from '../../../src/services/nodeSealedChannel';
import {
  decodePrivateRelayFrame,
  encodePrivateRelayFrame,
  PRIVATE_RELAY_MAX_PAYLOAD_BYTES,
} from '../../../src/services/privateRelayFrame';
import type { PrivateRelayFrame } from '../../../src/services/privateRelayFrame/type';
import { NodeTestWebSecurityCryptoLive } from '../support/nodeCryptoBinding';

const payload = Uint8Array.of(0, 1, 127, 128, 255);

describe('private relay frames', () => {
  it.each([
    { kind: 'request', exchangeId: 1, sequence: 0, payload },
    { kind: 'reply', exchangeId: 2, sequence: 0, payload },
    { kind: 'chunk', exchangeId: 1, sequence: 1, payload },
    { kind: 'end', exchangeId: 1, sequence: 2 },
    { kind: 'cancel', exchangeId: 2, sequence: 0 },
  ] satisfies PrivateRelayFrame[])('preserves $kind metadata and bytes on a sliced view', (frame) => {
    const encoded = encodePrivateRelayFrame(frame);
    const carrier = new Uint8Array(encoded.length + 10);
    carrier.set(encoded, 5);
    expect(decodePrivateRelayFrame(carrier.subarray(5, 5 + encoded.length))).toEqual(frame);
  });

  it('guards frame size without limiting the complete HTTP body', () => {
    const frame = {
      kind: 'chunk',
      exchangeId: 1,
      sequence: 1,
      payload: new Uint8Array(PRIVATE_RELAY_MAX_PAYLOAD_BYTES),
    } as const;
    const encoded = encodePrivateRelayFrame(frame);
    expect(decodePrivateRelayFrame(encoded)).toEqual(frame);
    const oversized = new Uint8Array(encoded.length + 1);
    oversized.set(encoded);
    expect(decodePrivateRelayFrame(oversized)).toBeUndefined();
    expect(() => encodePrivateRelayFrame({ ...frame, payload: oversized })).toThrow('Invalid private relay frame');
  });

  it('refuses unknown versions, types, invalid identifiers, and malformed control frames', () => {
    const frame = { kind: 'end', exchangeId: 1, sequence: 1 } as const;
    const encoded = encodePrivateRelayFrame(frame);
    expect(decodePrivateRelayFrame(encoded.subarray(0, encoded.length - 1))).toBeUndefined();
    for (const [offset, value] of [
      [0, 2],
      [1, 255],
      [5, 0],
      [9, 0],
    ] as const) {
      const invalid = encoded.slice();
      invalid[offset] = value;
      expect(decodePrivateRelayFrame(invalid)).toBeUndefined();
    }
    const trailing = new Uint8Array(encoded.length + 1);
    trailing.set(encoded);
    expect(decodePrivateRelayFrame(trailing)).toBeUndefined();
    for (const exchangeId of [0, -1, 1.5, 2 ** 32]) {
      expect(() => encodePrivateRelayFrame({ ...frame, exchangeId })).toThrow();
    }
    expect(() => encodePrivateRelayFrame({ kind: 'request', exchangeId: 1, sequence: 1, payload })).toThrow();
  });

  it('carries files and exchange metadata through existing end-to-end sealing', async () => {
    const handshake = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const client = await connectSealedChannel(handshake.publicKey);
    if (!client) throw new Error('No client channel');
    const host = handshake.accept(client.clientPublicKey);
    if (!host) throw new Error('No host channel');
    const frame = { kind: 'chunk', exchangeId: 5, sequence: 2, payload } as const;
    const sealed = await client.channel.seal(encodePrivateRelayFrame(frame));
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = host.open(sealed.envelope);
    expect(opened.ok && decodePrivateRelayFrame(opened.plaintext)).toEqual(frame);
    expect(host.open(sealed.envelope)).toEqual({ ok: false, failure: 'replay' });
  });
});
