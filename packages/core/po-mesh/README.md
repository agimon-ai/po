# @agimon-ai/po-mesh

Portable host federation primitives for Po: signed network rosters, quorum coordinator election, persistent voter storage, a fixed operation router, encrypted relay framing, and a deterministic election simulator. There are no direct Node imports in `src/`; the proof and sealed-channel adapters from `po-web-security` work on both Node and Cloudflare Workers.

This package handles **host routing**, not agent messaging. Agent-to-agent messaging (`network.send`, `network.ask`, `network.reply`) lives in `@agimon-ai/po-network`.

Import wire contracts from `@agimon-ai/po-mesh/federation`, the portable mesh from `@agimon-ai/po-mesh`, and the Node roster handshake from `@agimon-ai/po-mesh/rosterPeerLink`. Storage adapters borrow injected SQLite handles; host composition owns their lifetime.

## Network roster

`initialRosterState(networkId)` seeds a network, and `applyRoster(state, envelope, trust, now)` returns the next state or `undefined` if any signature or shape check fails. Snapshots, host entries, and changes are signed with `signEnvelope(key, 'po/roster/v1', payload)` using base64url-encoded DER P-256 SPKI keys (distinct from the P-256 ECDH keys used by sealed channels).

- The issuer signs the full snapshot, and each host entry must be backed by a device key locally pinned at that host for its owner. Never trust keys advertised inside an incoming snapshot.
- Persist the returned state before publishing it and revoke affected channels immediately when a member or host is removed.
- Retain the network epoch and highest removed enrollment generation per host across restarts. Equal epochs and rollbacks are rejected; a host ID can rejoin only with a newer enrollment generation.
- Voter changes and evictions require a network owner's pinned-device signature. Term changes require the named voter host's roster key and must strictly increase. `termChurnCount` and `termChurn` (3+ changes within 60 seconds) are diagnostics only.
- Owner roster authorization does not bypass election quorum commitment: voter-set changes still go through the election quorum protocol, adding or evicting one voter per authorized slot.

## Election storage and fencing

Open the database with the injected `po/sqlite` service at the composition root and call `createSqliteElectionStorage(database, seed)`. It stores election state (promises, accepted changes, and highest fence) in a network-keyed SQLite row. Use `transact` for pure election transitions and sign results only after commit. Never delete or reseed this row on restart, and always propagate storage errors.

Every coordinator mutation receiver must call `storage.mutate(network, lease, now, timing, verifyVote, effect)` so the fence and `effect(transaction)` commit atomically. On Cloudflare Workers, implement `ElectionStorage` with Durable Object storage and run `admitMutation` inside the same transaction. Verify votes against pinned epoch keys; a lease proves quorum, not application authorization.

## Router and relay

`createNetworkRouter` allows only declared `NETWORK_OPERATIONS`. Each handler supplies input validation, caller authorization, and execution; unknown operations fail closed. Mutation handlers must allowlist the destination operation and use persistent fencing.

`forwardNetworkFrame` routes `{ destinationHostId, sealed }` by host ID without keys or plaintext. `receiveNetworkFrame` requires an established sealed channel and a destination signed-request verifier (with single-use nonces) and never treats decryption alone as authorization. Channel counters reject replayed or stale frames. Reconnect with fresh authenticated channel keys rather than reusing keys with reset counters, and never use loopback plaintext pass-through for network traffic.

## Liveness and limits

- One voter can self-elect. Two voters require both; losing either pauses roster writes and coordinated relay service, while existing direct roster-authorized peer links continue serving authorized requests.
- A relay gateway can delay or drop traffic and sees destination/timing metadata, but cannot forge device proofs or decrypt payloads.
- Election is crash-fault-tolerant, not Byzantine-safe. Leases rely on bounded clock skew, and receivers require persistent fencing and atomic effects.
- Snapshots retain all signed evictions, the latest voter change per live host, and current-epoch term records so hosts can catch up across skipped epochs. Device host entries and owner voter/eviction records verify as of issuance (using the fresh issuer snapshot for freshness), while local pin revocation immediately invalidates old keys.

## Verification

```sh
pnpm exec nx run-many -t lint,typecheck,build,test -p @agimon-ai/po-mesh --parallel=1
```
