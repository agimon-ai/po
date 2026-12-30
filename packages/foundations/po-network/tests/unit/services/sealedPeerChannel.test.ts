import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createClientHandshake } from '@agimon-ai/po-web-security/node';
import { Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { peerRequestHeaders, verifyPeerRequest } from '../../../src/services/peerTransport';
import {
  authenticatedPeerPostEffect,
  createSealedPeerChannels,
  openPeerEpoch,
  signedPeerResponse,
} from '../../../src/services/sealedPeerChannel';

const peer = {
  hostId: 'remote',
  url: 'https://remote.example',
  secret: 's'.repeat(43),
  linkGeneration: 'generation',
  allowedSessionIds: [],
  allowedVoiceSessionIds: [],
};
const config = { version: 1 as const, hostId: 'local', peers: [peer] };
const hostCrypto = createNodePlatform().hostCrypto;

describe('sealedPeerChannel', () => {
  it('aborts a stalled response body at the exchange deadline', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        let active: AbortSignal | null | undefined;
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          active = init?.signal;
          return new Response(
            new ReadableStream({
              start(controller) {
                active?.addEventListener('abort', () => controller.error(active?.reason), { once: true });
                Deferred.doneUnsafe(reading, Effect.void);
              },
            }),
          );
        };
        const exchange = yield* Effect.forkChild(
          authenticatedPeerPostEffect({ config, peer, path: '/control', value: {}, hostCrypto, fetch }),
        );
        yield* Deferred.await(reading);
        yield* TestClock.adjust(9_999);
        expect(active?.aborted).toBe(false);
        yield* TestClock.adjust(1);
        expect(Exit.isFailure(yield* Fiber.await(exchange))).toBe(true);
        expect(active?.aborted).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
  it('keeps counters monotonic within an epoch and rejects old ciphertext in a fresh epoch', async () => {
    const epochs = createSealedPeerChannels();
    const client = createClientHandshake(nodeWebSecurityCrypto);
    const handshake = await epochs.handshake(peer, client.publicKey, { hostId: peer.hostId }, 100);
    const host = epochs.take(peer, handshake.epochId, 101)!;
    const channel = client.accept(handshake.publicKey)!;
    expect(channel.open(handshake.confirmation).ok).toBe(true);
    expect(channel.open(handshake.confirmation)).toEqual({ ok: false, failure: 'replay' });
    const first = channel.seal(Buffer.from('one'));
    const second = channel.seal(Buffer.from('two'));
    if (!first.ok || !second.ok) throw new Error('Could not seal.');
    expect((await host.open(first.envelope)).ok).toBe(true);
    expect(await host.open(first.envelope)).toEqual({ ok: false, failure: 'replay' });
    expect((await host.open(second.envelope)).ok).toBe(true);
    expect(epochs.take(peer, handshake.epochId, 102)).toBeUndefined();
    const nextClient = createClientHandshake(nodeWebSecurityCrypto);
    const next = await epochs.handshake(peer, nextClient.publicKey, {}, 200);
    const nextHost = epochs.take(peer, next.epochId, 201)!;
    expect(await nextHost.open(first.envelope)).toEqual({ ok: false, failure: 'auth' });
    const nextChannel = nextClient.accept(next.publicKey)!;
    const nextSealed = nextChannel.seal(Buffer.from('new epoch'));
    if (!nextSealed.ok) throw new Error('Could not seal.');
    expect((await nextHost.open(nextSealed.envelope)).ok).toBe(true);
  });

  it('fences a handshake cleared while WebCrypto is pending', async () => {
    const epochs = createSealedPeerChannels();
    const pending = epochs.handshake(peer, createClientHandshake(nodeWebSecurityCrypto).publicKey, {});
    epochs.clear();
    await expect(pending).rejects.toThrow('revoked');
  });

  it('expires epochs and refuses channels owned by another host or link generation', async () => {
    const epochs = createSealedPeerChannels();
    const client = createClientHandshake(nodeWebSecurityCrypto);
    const a = await epochs.handshake(peer, client.publicKey, {}, 100);
    expect(epochs.take(peer, a.epochId, 60_100)).toBeUndefined();
    const b = await epochs.handshake(peer, client.publicKey, {}, 100);
    expect(epochs.take({ ...peer, hostId: 'other' }, b.epochId, 101)).toBeUndefined();
    const c = await epochs.handshake(peer, client.publicKey, {}, 100);
    expect(epochs.take({ ...peer, linkGeneration: 'replacement' }, c.epochId, 101)).toBeUndefined();
  });

  it('authenticates both directions and delivers nothing at a wrong-secret URL', async () => {
    const requestBody = '{}';
    const headers = peerRequestHeaders(
      'local',
      { ...peer, secret: 'wrong-secret'.repeat(4) },
      'POST',
      '/control',
      requestBody,
      undefined,
      hostCrypto,
    );
    expect(
      verifyPeerRequest(
        { ...config, hostId: 'remote', peers: [{ ...peer, hostId: 'local' }] },
        new Request('https://remote.example/control', { method: 'POST', headers }),
        requestBody,
        undefined,
        hostCrypto,
      ),
    ).toBeUndefined();
    const fake = vi.fn<typeof fetch>(async () => Response.json({ publicKey: 'attacker', epochId: 'fake' }));
    await expect(openPeerEpoch({ config, peer, hostCrypto, fetch: fake })).rejects.toThrow('authenticated');
    expect(fake).toHaveBeenCalledTimes(1);
    const target = fake.mock.calls[0]![0];
    expect(target instanceof URL ? target.pathname : target instanceof Request ? target.url : target).toContain(
      '/control',
    );
    expect(fake.mock.calls[0]![1]!.redirect).toBe('error');
  });

  it('rejects replayed handshake responses whose signed transcript belongs to another client', async () => {
    const hostConfig = { ...config, hostId: 'remote' };
    const response = signedPeerResponse(
      hostConfig,
      peer,
      '/control',
      {
        echo: 'old-client',
        epochId: 'old',
        publicKey: 'old',
      },
      hostCrypto,
    );
    const fake = vi.fn<typeof fetch>(async () => response);
    await expect(openPeerEpoch({ config, peer, hostCrypto, fetch: fake })).rejects.toThrow('transcript');
  });
});
