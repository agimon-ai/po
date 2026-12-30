import { federationEnvelopeFields } from '@agimon-ai/po-web-security';
import { validFederationTime, verifyAttestation } from '@agimon-ai/po-web-security/browser';
import { Cause, Effect, Exit, Ref } from 'effect';

import { RosterLinkFailure } from '../../dataTypes/meshErrors.js';
import type {
  PortableSealedChannel,
  RosterChannelCrypto,
  RosterLinkProof,
  RosterPeerChannel,
  RosterPeerLinkPorts,
  RosterPeerLinks,
  SignedRosterLinkProof,
} from './type';

const LINK_TTL = 60_000;

/** Account links are separate from legacy session-peer secrets and permissions.
 * A fresh signed ephemeral exchange uses the host key in the verified C6 roster.
 * Coordinator availability is irrelevant. Roster removal or rotation fences all
 * existing channel uses; applications must sync and persist C6 before exposing it.
 */
export function createPortableLink(
  ports: RosterPeerLinkPorts,
  prepare: RosterChannelCrypto,
): RosterPeerLinks & { close(): void } {
  const consumed = Ref.makeUnsafe(new Map<string, number>());
  let closed = false;
  // Pin both identities before any async crypto or authorization, not after a possible rotation.
  function pin(hostId: string) {
    const { networkId, epoch, hosts } = ports.roster();
    const remote = hosts.find((h) => h.hostId === hostId)?.publicKey;
    const local = hosts.find((h) => h.hostId === ports.hostId)?.publicKey;
    if (closed || !remote || !local || hostId === ports.hostId) throw new Error('Host is not in roster');
    const valid = () => {
      const current = ports.roster();
      return (
        !closed &&
        current.networkId === networkId &&
        current.epoch === epoch &&
        current.hosts.some((h) => h.hostId === hostId && h.publicKey === remote) &&
        current.hosts.some((h) => h.hostId === ports.hostId && h.publicKey === local)
      );
    };
    function check(payload: RosterLinkProof) {
      if (!valid() || !validFederationTime('po/host-request/v1', payload, ports.now()))
        throw new Error('Roster link refused');
    }
    async function verify(proof: SignedRosterLinkProof) {
      const payload = { ...proof.payload };
      if (
        proof.tag !== 'po/host-request/v1' ||
        Object.keys(proof).sort().join(',') !== 'payload,signature,tag' ||
        payload.hostId !== hostId ||
        payload.destinationHostId !== ports.hostId ||
        payload.networkId !== networkId ||
        payload.epoch !== epoch ||
        typeof payload.publicKey !== 'string' ||
        !payload.publicKey ||
        typeof payload.challenge !== 'string' ||
        !payload.challenge ||
        typeof payload.echo !== 'string' ||
        !(await verifyAttestation(remote!, proof.tag, federationEnvelopeFields(payload), proof.signature))
      )
        throw new Error('Roster link refused');
      check(payload);
      return payload;
    }
    return { networkId, epoch, valid, check, verify };
  }
  function wrap(
    channel: PortableSealedChannel,
    hostId: string,
    generation: string,
    valid: () => boolean,
  ): RosterPeerChannel {
    return {
      generation,
      async seal(plaintext) {
        if (!valid()) return { ok: false, failure: 'auth' };
        const sealed = await channel.seal(plaintext);
        return valid() ? sealed : { ok: false, failure: 'auth' };
      },
      async open(envelope) {
        if (!valid()) return undefined;
        const opened = await channel.open(envelope);
        if (!opened.ok || !valid() || !(await ports.verifyRequest(opened.plaintext, hostId)) || !valid())
          return undefined;
        return opened.plaintext;
      },
    };
  }
  const link = {
    async connect(...[hostId, token, exchange]: Parameters<RosterPeerLinks['connect']>) {
      if (closed) throw new Error('Roster link closed');
      const snapshot = pin(hostId);
      const handshake = await prepare('client');
      const issuedAt = ports.now();
      const payload: RosterLinkProof = {
        networkId: snapshot.networkId,
        epoch: snapshot.epoch,
        hostId: ports.hostId,
        destinationHostId: hostId,
        publicKey: handshake.publicKey,
        challenge: crypto.randomUUID(),
        echo: '',
        issuedAt,
        expiresAt: issuedAt + LINK_TTL,
      };
      const signed = await ports.sign(payload);
      snapshot.check(payload);
      const reply = await snapshot.verify(await exchange(signed, token));
      if (
        reply.hostId !== hostId ||
        reply.challenge !== payload.challenge ||
        reply.echo !== payload.publicKey ||
        reply.epoch !== payload.epoch
      )
        throw new Error('Roster link response mismatch');
      const channel = await handshake.accept(reply.publicKey);
      if (!channel) throw new Error('Invalid roster channel');
      snapshot.check(payload);
      snapshot.check(reply);
      return wrap(channel, hostId, payload.challenge + '.' + reply.publicKey, snapshot.valid);
    },
    async accept(...[proof, token]: Parameters<RosterPeerLinks['accept']>) {
      const snapshot = pin(proof.payload.hostId);
      const payload = await snapshot.verify(proof);
      if (payload.echo !== '' || !(await ports.authorize(token, payload.hostId, payload.networkId)))
        throw new Error('Roster link denied');
      // Authorization may await a roster sync. Recheck before committing the link.
      snapshot.check(payload);
      const id = JSON.stringify([payload.hostId, payload.challenge]);
      const now = ports.now();
      const reserved = Effect.runSync(
        Ref.modify(consumed, (entries) => {
          for (const [key, expiry] of entries) if (expiry <= now) entries.delete(key);
          if (entries.has(id) || entries.size >= 1024) return [false, entries];
          entries.set(id, payload.expiresAt);
          return [true, entries];
        }),
      );
      if (!reserved) throw new Error('Roster link replayed');
      const handshake = await prepare('host');
      const channel = await handshake.accept(payload.publicKey);
      if (!channel) throw new Error('Invalid roster channel');
      const issuedAt = ports.now();
      const response = await ports.sign({
        ...payload,
        hostId: ports.hostId,
        destinationHostId: payload.hostId,
        publicKey: handshake.publicKey,
        echo: payload.publicKey,
        issuedAt,
        expiresAt: issuedAt + LINK_TTL,
      });
      snapshot.check(payload);
      return {
        proof: response,
        channel: wrap(channel, payload.hostId, payload.challenge + '.' + handshake.publicKey, snapshot.valid),
      };
    },
  };
  const connect = Effect.fn('po_mesh.roster_connect', { captureStackTrace: false })(
    (...args: Parameters<RosterPeerLinks['connect']>) =>
      Effect.tryPromise({ try: () => link.connect(...args), catch: (cause) => new RosterLinkFailure({ cause }) }),
  );
  const accept = Effect.fn('po_mesh.roster_accept', { captureStackTrace: false })(
    (...args: Parameters<RosterPeerLinks['accept']>) =>
      Effect.tryPromise({ try: () => link.accept(...args), catch: (cause) => new RosterLinkFailure({ cause }) }),
  );
  const unwrap = async <A>(operation: Effect.Effect<A, RosterLinkFailure>) => {
    const exit = await Effect.runPromiseExit(operation);
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.squash(exit.cause);
    throw failure instanceof RosterLinkFailure ? failure.cause : failure;
  };
  return {
    connect: (...args) => unwrap(connect(...args)),
    accept: (...args) => unwrap(accept(...args)),
    close() {
      closed = true;
      Effect.runSync(Ref.set(consumed, new Map()));
    },
  };
}
