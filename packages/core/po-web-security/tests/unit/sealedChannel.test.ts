import { ECDH, createECDH } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  channelFromSecret,
  connectSealedChannel,
  deriveEcdhSecret,
  deriveHkdfBits,
  encodeBase64Url,
  generateEcdhKeyPair,
  type SealedChannel as ClientChannel,
} from '../../src/services/browserSealedChannel';
import { createHostHandshake, type SealedChannel as ServerChannel } from '../../src/services/nodeSealedChannel';
import { NONCE_BYTES, NONCE_PREFIX_BYTES, SEALED_VERSION, createReplayWindow } from '../../src/types/sealedChannel';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

const text = new TextEncoder();
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

let server: ServerChannel;
let client: ClientChannel;

/**
 * Both halves over one ECDH secret.
 *
 * The client's nonce prefix is zero and the server's is random, which is the
 * real arrangement: each side chooses its own and the other reads it off the
 * wire, so the two directions can never collide in nonce space.
 */
beforeEach(async () => {
  const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
  const peer = createECDH('prime256v1');
  peer.generateKeys();
  const accepted = host.accept(peer.getPublicKey().toString('base64url'));
  if (accepted === undefined) throw new Error('the host refused the handshake');
  server = accepted;

  const secret = peer.computeSecret(Buffer.from(host.publicKey, 'base64url'));
  const copy = new Uint8Array(new ArrayBuffer(secret.length));
  copy.set(secret);
  client = await channelFromSecret(copy.buffer, 'c2s', new Uint8Array(NONCE_PREFIX_BYTES));
});

describe('node seals and WebCrypto opens', () => {
  it('round-trips server to client', async () => {
    const sealed = server.seal(text.encode('from the hub'));
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = await client.open(sealed.envelope);
    expect(opened.ok && decode(opened.plaintext)).toBe('from the hub');
  });

  it('round-trips client to server', async () => {
    const sealed = await client.seal(text.encode('from the phone'));
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = server.open(sealed.envelope);
    expect(opened.ok && decode(opened.plaintext)).toBe('from the phone');
  });

  it('carries binary untouched, which is what the Pi socket needs', async () => {
    const payload = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const sealed = server.seal(payload);
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = await client.open(sealed.envelope);
    expect(opened.ok && Array.from(opened.plaintext)).toEqual(Array.from(payload));
  });

  it('keeps a long conversation in order', async () => {
    for (let index = 0; index < 200; index += 1) {
      const sealed = server.seal(text.encode(`message ${String(index)}`));
      if (!sealed.ok) throw new Error(sealed.failure);
      const opened = await client.open(sealed.envelope);
      expect(opened.ok && decode(opened.plaintext)).toBe(`message ${String(index)}`);
    }
  });
});

describe('nonce discipline', () => {
  it('never repeats a nonce across ten thousand messages', () => {
    // A repeated nonce under one AES-GCM key leaks the XOR of two plaintexts
    // and the authentication subkey. This is the assertion that matters most.
    const seen = new Set<string>();
    for (let index = 0; index < 10_000; index += 1) {
      const sealed = server.seal(text.encode('x'));
      if (!sealed.ok) throw new Error(sealed.failure);
      seen.add(sealed.envelope.n);
    }
    expect(seen.size).toBe(10_000);
  });

  it('keeps the two directions in separate nonce spaces', async () => {
    const fromServer = server.seal(text.encode('a'));
    const fromClient = await client.seal(text.encode('a'));
    if (!fromServer.ok || !fromClient.ok) throw new Error('seal failed');
    expect(fromServer.envelope.n).not.toBe(fromClient.envelope.n);
  });

  it('emits a nonce of exactly the standard length', () => {
    const sealed = server.seal(text.encode('a'));
    if (!sealed.ok) throw new Error(sealed.failure);
    expect(Buffer.from(sealed.envelope.n, 'base64url')).toHaveLength(NONCE_BYTES);
  });
});

describe('what a relay cannot do', () => {
  it('refuses a replayed message', async () => {
    const sealed = server.seal(text.encode('once'));
    if (!sealed.ok) throw new Error(sealed.failure);
    await client.open(sealed.envelope);
    expect(await client.open(sealed.envelope)).toEqual({ ok: false, failure: 'replay' });
  });

  it('refuses a message whose counter went backwards', async () => {
    const first = server.seal(text.encode('one'));
    const second = server.seal(text.encode('two'));
    if (!first.ok || !second.ok) throw new Error('seal failed');
    await client.open(second.envelope);
    expect(await client.open(first.envelope)).toEqual({ ok: false, failure: 'replay' });
  });

  it('refuses a ciphertext with one bit flipped', async () => {
    const sealed = server.seal(text.encode('intact'));
    if (!sealed.ok) throw new Error(sealed.failure);
    const body = Buffer.from(sealed.envelope.c, 'base64url');
    body[0] ^= 1;
    const opened = await client.open({ ...sealed.envelope, c: body.toString('base64url') });
    expect(opened).toEqual({ ok: false, failure: 'auth' });
  });

  it('refuses a message whose tag was replaced', async () => {
    const sealed = server.seal(text.encode('intact'));
    if (!sealed.ok) throw new Error(sealed.failure);
    const body = Buffer.from(sealed.envelope.c, 'base64url');
    body[body.length - 1] ^= 0xff;
    expect(await client.open({ ...sealed.envelope, c: body.toString('base64url') })).toEqual({
      ok: false,
      failure: 'auth',
    });
  });

  it('cannot replay a server message back at the server', () => {
    // Separate keys per direction is what stops this; one shared key would let
    // a relay bounce a message and have it verify.
    const sealed = server.seal(text.encode('echo'));
    if (!sealed.ok) throw new Error(sealed.failure);
    expect(server.open(sealed.envelope).ok).toBe(false);
  });

  it('refuses an envelope from a different handshake', async () => {
    const stranger = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const peer = createECDH('prime256v1');
    peer.generateKeys();
    const other = stranger.accept(peer.getPublicKey().toString('base64url'));
    if (other === undefined) throw new Error('no channel');
    const sealed = other.seal(text.encode('not yours'));
    if (!sealed.ok) throw new Error(sealed.failure);
    expect((await client.open(sealed.envelope)).ok).toBe(false);
  });
});

describe('malformed input', () => {
  it.each([
    [{ v: SEALED_VERSION + 1, n: 'AAAA', c: 'AAAA' }, 'version'],
    [{ v: SEALED_VERSION, n: 'AAAA', c: 'AAAA' }, 'malformed'],
    [{ v: SEALED_VERSION, n: 'not base64!', c: 'AAAA' }, 'malformed'],
    [{ nope: true }, 'malformed'],
    ['a string', 'malformed'],
    [undefined, 'malformed'],
  ])('reports %j as %s', async (envelope, failure) => {
    expect(await client.open(envelope)).toEqual({ ok: false, failure });
    expect(server.open(envelope)).toEqual({ ok: false, failure });
  });
});

describe('the handshake', () => {
  it('refuses a peer key that is not a point on the curve', () => {
    expect(createHostHandshake(NodeTestWebSecurityCryptoLive).accept('bm90LWEta2V5')).toBeUndefined();
  });

  it('lets the browser side complete against the host key from the QR', async () => {
    const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const connected = await connectSealedChannel(host.publicKey);
    if (connected === undefined) throw new Error('the browser refused the handshake');
    const accepted = host.accept(connected.clientPublicKey);
    if (accepted === undefined) throw new Error('the host refused the browser key');
    const sealed = accepted.seal(text.encode('hello phone'));
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = await connected.channel.open(sealed.envelope);
    expect(opened.ok && decode(opened.plaintext)).toBe('hello phone');
  });

  it('refuses a peer key already accepted in any point encoding', async () => {
    const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const connected = await connectSealedChannel(host.publicKey);
    if (connected === undefined) throw new Error('the browser refused the handshake');
    expect(host.accept(connected.clientPublicKey)).toBeDefined();
    expect(host.accept(connected.clientPublicKey)).toBeUndefined();
    const compressed = ECDH.convertKey(
      Buffer.from(connected.clientPublicKey, 'base64url'),
      'prime256v1',
      undefined,
      undefined,
      'compressed',
    ).toString('base64url');
    expect(host.accept(compressed)).toBeUndefined();
  });

  it('gives a different secret to every tunnel', () => {
    expect(createHostHandshake(NodeTestWebSecurityCryptoLive).publicKey).not.toBe(
      createHostHandshake(NodeTestWebSecurityCryptoLive).publicKey,
    );
  });

  it('derives matching HKDF bits from ECDH key pairs and rejects invalid peer keys', async () => {
    const alice = await generateEcdhKeyPair();
    const bob = await generateEcdhKeyPair();
    const aliceSecret = await deriveEcdhSecret(alice.privateKey, bob.publicKey);
    const bobSecret = await deriveEcdhSecret(bob.privateKey, alice.publicKey);
    const aliceDerived = await deriveHkdfBits(aliceSecret, { salt: 'salt-1', info: 'info-1' });
    const bobDerived = await deriveHkdfBits(bobSecret, {
      salt: new TextEncoder().encode('salt-1'),
      info: new TextEncoder().encode('info-1'),
    });
    expect(encodeBase64Url(aliceDerived)).toBe(encodeBase64Url(bobDerived));
    expect(encodeBase64Url(aliceDerived)).toHaveLength(43);
    await expect(deriveEcdhSecret(alice.privateKey, '!!!not-base64!!!')).rejects.toThrow(TypeError);
  });
});

describe('sliding replay window', () => {
  it('validates window bounds and tracks seen counters without accepting duplicates', () => {
    expect(() => createReplayWindow(0)).toThrow(RangeError);
    expect(() => createReplayWindow(1.5)).toThrow(RangeError);
    expect(() => createReplayWindow(100_000)).toThrow(RangeError);

    const strict = createReplayWindow(1);
    expect(strict.commit(0n)).toBe(true);
    expect(strict.commit(0n)).toBe(false);
    expect(strict.commit(2n)).toBe(true);
    expect(strict.commit(1n)).toBe(false);

    const sliding = createReplayWindow(4);
    expect(sliding.commit(2n)).toBe(true);
    expect(sliding.commit(0n)).toBe(true);
    expect(sliding.commit(1n)).toBe(true);
    expect(sliding.commit(1n)).toBe(false);
    expect(sliding.commit(5n)).toBe(true);
    // Window is now [2, 5]; counter 1 is older than the window, 2 is already seen, 3 and 4 are unseen.
    expect(sliding.canAccept(1n)).toBe(false);
    expect(sliding.canAccept(2n)).toBe(false);
    expect(sliding.commit(3n)).toBe(true);
    expect(sliding.commit(4n)).toBe(true);
    expect(sliding.commit(3n)).toBe(false);
  });

  it('accepts out-of-order delivery within the window in both directions and rejects duplicates or stale counters', async () => {
    const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const connected = await connectSealedChannel(host.publicKey, { replayWindow: 4 });
    if (connected === undefined) throw new Error('the browser refused the handshake');
    const hostChannel = host.accept(connected.clientPublicKey, { replayWindow: 4 });
    if (hostChannel === undefined) throw new Error('the host refused the handshake');

    const c2s = await Promise.all(
      ['req-0', 'req-1', 'req-2', 'req-3', 'req-4', 'req-5'].map((label) => connected.channel.seal(text.encode(label))),
    );
    const envelopes = c2s.map((entry) => {
      if (!entry.ok) throw new Error(entry.failure);
      return entry.envelope;
    });
    // Concurrent seal() calls must produce distinct nonces.
    expect(new Set(envelopes.map((entry) => entry.n)).size).toBe(envelopes.length);

    // Deliver out of order: 2, 0, 1.
    const open2 = hostChannel.open(envelopes[2]);
    const open0 = hostChannel.open(envelopes[0]);
    const open1 = hostChannel.open(envelopes[1]);
    expect(open2.ok && decode(open2.plaintext)).toBe('req-2');
    expect(open0.ok && decode(open0.plaintext)).toBe('req-0');
    expect(open1.ok && decode(open1.plaintext)).toBe('req-1');
    // Replaying an already-seen out-of-order message fails.
    expect(hostChannel.open(envelopes[0])).toEqual({ ok: false, failure: 'replay' });

    // Advance highest to 5 (window covers [2, 5]), then check counter 3 succeeds while counter 1 would be stale.
    const open5 = hostChannel.open(envelopes[5]);
    expect(open5.ok && decode(open5.plaintext)).toBe('req-5');
    const open3 = hostChannel.open(envelopes[3]);
    expect(open3.ok && decode(open3.plaintext)).toBe('req-3');

    // Server to client out of order + concurrent duplicate open protection.
    const s2c0 = hostChannel.seal(text.encode('res-0'));
    const s2c1 = hostChannel.seal(text.encode('res-1'));
    const s2c2 = hostChannel.seal(text.encode('res-2'));
    if (!s2c0.ok || !s2c1.ok || !s2c2.ok) throw new Error('server seal failed');

    const [dupA, dupB] = await Promise.all([
      connected.channel.open(s2c2.envelope),
      connected.channel.open(s2c2.envelope),
    ]);
    const outcomes = [dupA, dupB];
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
    expect(outcomes.filter((r) => !r.ok && r.failure === 'replay')).toHaveLength(1);

    const late0 = await connected.channel.open(s2c0.envelope);
    const late1 = await connected.channel.open(s2c1.envelope);
    expect(late0.ok && decode(late0.plaintext)).toBe('res-0');
    expect(late1.ok && decode(late1.plaintext)).toBe('res-1');
  });

  it('does not advance the sliding replay window on a forged high counter', async () => {
    const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const connected = await connectSealedChannel(host.publicKey, { replayWindow: 4 });
    if (connected === undefined) throw new Error('the browser refused the handshake');
    const hostChannel = host.accept(connected.clientPublicKey, { replayWindow: 4 });
    if (hostChannel === undefined) throw new Error('the host refused the handshake');

    const legitimate = await connected.channel.seal(text.encode('legit-0'));
    if (!legitimate.ok) throw new Error(legitimate.failure);

    const forgedNonce = Buffer.alloc(NONCE_BYTES);
    forgedNonce.writeBigUInt64BE(1_000_000n, NONCE_PREFIX_BYTES);
    const forged = { ...legitimate.envelope, n: forgedNonce.toString('base64url') };
    expect(hostChannel.open(forged)).toEqual({ ok: false, failure: 'auth' });

    const opened = hostChannel.open(legitimate.envelope);
    expect(opened.ok && decode(opened.plaintext)).toBe('legit-0');
  });
});
