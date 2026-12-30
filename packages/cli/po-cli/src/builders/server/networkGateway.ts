import type { PoApiSocket } from '@agimon-ai/po-core/packageApi';
import { forwardRelayTraffic, verifyHostProof, type Lease, type NetworkRosterState } from '@agimon-ai/po-mesh';
import { Effect, Exit, Scope } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';

/** A gateway sees routing metadata and ciphertext only. Authority stays at destinations. */
export function createNetworkGateway(ports: {
  networkId: string;
  hostId: string;
  now(): number;
  maxClockSkewMs?: number;
  roster(): NetworkRosterState;
  coordinator(): Promise<Lease | undefined>;
}) {
  const admitted = new Map<string, { socket: PoApiSocket; key: string }>();
  const pending = new Set<PoApiSocket>();
  const lifetime = Scope.makeUnsafe();
  let closed = false;
  // coordinator verifies the durable certificate. Fence again after each await.
  function valid(lease: Lease | undefined) {
    return (
      !closed &&
      lease?.candidate === ports.hostId &&
      lease.network === ports.networkId &&
      lease.expiresAt > ports.now() + (ports.maxClockSkewMs ?? 0) &&
      ports.roster().hosts.some((h) => h.hostId === ports.hostId)
    );
  }
  function dropRemoved() {
    const roster = ports.roster();
    for (const [hostId, entry] of admitted) {
      if (!roster.hosts.some((host) => host.hostId === hostId && host.publicKey === entry.key)) {
        admitted.delete(hostId);
        entry.socket.close();
      }
    }
  }
  return {
    async refresh() {
      dropRemoved();
      if (!valid(await ports.coordinator())) {
        for (const entry of admitted.values()) entry.socket.close();
        admitted.clear();
        for (const socket of pending) socket.close();
        pending.clear();
      }
    },
    async accept(socket: PoApiSocket, url: URL) {
      if (
        !valid(await ports.coordinator()) ||
        url.pathname !== `/api/networks/${encodeURIComponent(ports.networkId)}/relay`
      ) {
        socket.close();
        return;
      }
      const challenge = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const expiresAt = ports.now() + 30_000;
      let attempted = false;
      let hostId: string | undefined;
      let serial: Promise<unknown> = Promise.resolve();
      pending.add(socket);
      const connection = Scope.forkUnsafe(lifetime);
      const timer = Effect.runSync(
        Effect.forkIn(
          Effect.sleep(30_000).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (!hostId) socket.close();
              }),
            ),
          ),
          connection,
          { startImmediately: true },
        ),
      );
      socket.onClose(() => {
        void Effect.runPromise(Scope.close(connection, Exit.void));
        pending.delete(socket);
        if (hostId && admitted.get(hostId)?.socket === socket) admitted.delete(hostId);
      });
      let queued = 0;
      socket.onMessage((bytes) => {
        if (
          ++queued > 32 ||
          (typeof bytes === 'string' ? new TextEncoder().encode(bytes).byteLength : bytes.byteLength) > 1_048_576
        )
          return socket.close();
        serial = serial
          .then(async () => {
            const lease = await ports.coordinator();
            if (!socket.isOpen || !valid(lease)) {
              socket.close();
              return;
            }
            dropRemoved();
            const value = JSON.parse(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
            if (!hostId) {
              if (attempted) {
                socket.close();
                return;
              }
              attempted = true; // Single use, even on an invalid attempt.
              if (ports.now() >= expiresAt) {
                socket.close();
                return;
              }
              const host = ports.roster().hosts.find((entry) => entry.hostId === value?.payload?.hostId);
              if (
                !host ||
                !verifyHostProof(
                  host.publicKey,
                  value,
                  {
                    networkId: ports.networkId,
                    hostId: host.hostId,
                    destination: ports.hostId,
                    method: 'RELAY',
                    path: url.pathname,
                    nonce: challenge,
                  },
                  ports.now(),
                  cliHost.webSecurityCrypto,
                )
              ) {
                socket.close();
                return;
              }
              hostId = host.hostId;
              timer.interruptUnsafe();
              pending.delete(socket);
              admitted.get(hostId)?.socket.close();
              admitted.set(hostId, { socket, key: host.publicKey });
              socket.send(JSON.stringify({ admitted: true, hostId, lease }));
              return;
            }
            if (admitted.get(hostId)?.socket !== socket) {
              socket.close();
              return;
            }
            if (
              !forwardRelayTraffic(value, ports.networkId, hostId, (destination, frame) => {
                const target = admitted.get(destination);
                if (!target || !target.socket.isOpen) return true;
                target.socket.send(JSON.stringify(frame));
                return true;
              })
            )
              socket.close();
          })
          .catch(() => socket.close())
          .finally(() => {
            queued--;
          });
      });
      socket.send(JSON.stringify({ challenge, expiresAt }));
    },
    close() {
      closed = true;
      void Effect.runPromise(Scope.close(lifetime, Exit.void));
      for (const entry of admitted.values()) entry.socket.close();
      for (const socket of pending) socket.close();
      admitted.clear();
      pending.clear();
    },
  };
}
