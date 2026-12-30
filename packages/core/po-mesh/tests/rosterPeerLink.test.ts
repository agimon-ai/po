import { generateKeyPairSync } from 'node:crypto';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import type { FederationTag, FederationValidity } from '@agimon-ai/po-web-security';
import { signEnvelope as rawSignEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { describe, expect, it } from 'vitest';

const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  k: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(k, tag, value, NodeWebSecurityCryptoLive);

import { createRosterPeerLink } from '../src/services/peerLink/roster';
import { createRosterPeerLink as edgeLink } from '../src/services/peerLink/roster.edge';
import type { RosterLinkSnapshot, RosterPeerChannel, SignedRosterLinkProof } from '../src/services/peerLink/type';

function fixture(now = () => 100_000, factories = [createRosterPeerLink, createRosterPeerLink]) {
  const keys = ['h1', 'h2'].map((hostId) => {
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { hostId, key, publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') };
  });
  let snapshot: RosterLinkSnapshot = { networkId: 'n', epoch: 1, hosts: keys };
  let allowed = true;
  const create = ({ hostId, key }: (typeof keys)[number], index: number) =>
    factories[index]({
      crypto: NodeWebSecurityCryptoLive,
      hostId,
      roster: () => snapshot,
      now,
      sign: async (payload) => signEnvelope(key.privateKey, 'po/host-request/v1', payload),
      authorize: async (token) => token === 'member-token',
      verifyRequest: async (bytes) => allowed && new TextDecoder().decode(bytes) === 'signed-request',
    });
  const links = keys.map(create);
  return {
    links,
    restart: () => {
      links[1].close();
      links[1] = create(keys[1], 1);
    },
    keys,
    snapshot: () => snapshot,
    update: (next: RosterLinkSnapshot) => {
      snapshot = next;
    },
    revoke: () => {
      allowed = false;
    },
  };
}

describe('roster-authorized peer links', () => {
  it('two hosts, one voter down: no coordinator is needed for a direct authorized channel', async () => {
    // No coordinator or invitation is supplied to either peer.
    let now = 100_000;
    const f = fixture(() => now++);
    let server!: RosterPeerChannel;
    const client = await f.links[0].connect('h2', 'member-token', async (proof, token) => {
      const accepted = await f.links[1].accept(proof, token);
      server = accepted.channel;
      return accepted.proof;
    });
    const sealed = await client.seal(new TextEncoder().encode('signed-request'));
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) throw new Error('seal failed');
    expect(new TextDecoder().decode(await server.open(sealed.envelope))).toBe('signed-request');
    expect(await server.open(sealed.envelope)).toBeUndefined();
    const unsigned = await client.seal(new TextEncoder().encode('unsigned'));
    if (!unsigned.ok) throw new Error('seal failed');
    expect(await server.open(unsigned.envelope)).toBeUndefined();
    f.update({ ...f.snapshot(), epoch: 2, hosts: [f.keys[0]] });
    expect((await client.seal(new Uint8Array())).ok).toBe(false);
    expect(await server.open(sealed.envelope)).toBeUndefined();
  });
  it.each(['challenge', 'echo'])('rejects a signed reply with a mismatched %s', async (field) => {
    const f = fixture(undefined, [edgeLink, createRosterPeerLink]);
    await expect(
      f.links[0].connect('h2', 'member-token', async (proof, token) => {
        const accepted = await f.links[1].accept(proof, token);
        return signEnvelope(f.keys[1].key.privateKey, 'po/host-request/v1', {
          ...accepted.proof.payload,
          [field]: 'unrelated',
        });
      }),
    ).rejects.toThrow('response mismatch');
  });
  it('refuses a delayed response after the request proof expires', async () => {
    let now = 100_000;
    const f = fixture(() => now, [createRosterPeerLink, edgeLink]);
    await expect(
      f.links[0].connect('h2', 'member-token', async (proof, token) => {
        const accepted = await f.links[1].accept(proof, token);
        now = proof.payload.expiresAt;
        return accepted.proof;
      }),
    ).rejects.toThrow('refused');
  });
  it('refuses invalid membership tokens, forged host signatures and handshake replay', async () => {
    const f = fixture();
    let captured!: SignedRosterLinkProof;
    await expect(
      f.links[0].connect('h2', 'wrong-token', async (proof, token) => {
        return (await f.links[1].accept(proof, token)).proof;
      }),
    ).rejects.toThrow('denied');
    await f.links[0].connect('h2', 'member-token', async (proof, token) => {
      captured = proof;
      return (await f.links[1].accept(proof, token)).proof;
    });
    await expect(f.links[1].accept(captured, 'member-token')).rejects.toThrow('replayed');
    await expect(f.links[1].accept({ ...captured, signature: 'forged' }, 'member-token')).rejects.toThrow('refused');
    f.update({ ...f.snapshot(), epoch: 2 });
    await expect(f.links[1].accept(captured, 'member-token')).rejects.toThrow('refused');
  });
});
for (const [from, clientLink] of Object.entries({ node: createRosterPeerLink, edge: edgeLink })) {
  for (const [to, serverLink] of Object.entries({ node: createRosterPeerLink, edge: edgeLink })) {
    it(from + ' to ' + to + ': duplex, reordered, duplicate, restart and rotation fencing', async () => {
      const f = fixture(undefined, [clientLink, serverLink]);
      async function connect() {
        let server!: RosterPeerChannel;
        const client = await f.links[0].connect('h2', 'member-token', async (proof, token) => {
          const accepted = await f.links[1].accept(proof, token);
          server = accepted.channel;
          return accepted.proof;
        });
        expect(client.generation).toBe(server.generation);
        return { client, server };
      }
      const bytes = new TextEncoder().encode('signed-request');
      async function frame(channel: RosterPeerChannel) {
        const sealed = await channel.seal(bytes);
        if (!sealed.ok) throw new Error('seal failed');
        return sealed.envelope;
      }
      const { client, server } = await connect();
      const [first, second, lost] = await Promise.all([frame(client), frame(client), frame(client)]);
      expect(first.n).not.toEqual(second.n);
      expect(await server.open(first)).toEqual(bytes);
      expect((await Promise.all([server.open(second), server.open(second)])).filter(Boolean)).toEqual([bytes]);
      const late = await frame(server);
      expect(await client.open(await frame(server))).toEqual(bytes);
      expect(await client.open(late)).toBeUndefined();
      f.restart();
      const fresh = await connect();
      expect(fresh.client.generation).not.toBe(client.generation);
      expect(await fresh.server.open(lost)).toBeUndefined();
      expect(await fresh.server.open(await frame(fresh.client))).toEqual(bytes);
      f.revoke();
      expect(await fresh.server.open(await frame(fresh.client))).toBeUndefined();
      const pending = fresh.client.seal(bytes);
      f.update({ ...f.snapshot(), hosts: [f.keys[0], { hostId: 'h2', publicKey: f.keys[0].publicKey }] });
      expect(await pending).toEqual({ ok: false, failure: 'auth' });
      expect(await server.open(lost)).toBeUndefined();
    });
  }
}
