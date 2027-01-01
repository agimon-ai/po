# @agimon-ai/po-network

Fixed agent communication extension for Po. Import communication APIs from the root, or mount `@agimon-ai/po-network/extensions/server`.

## Topology boundary

- `@agimon-ai/po-mesh` owns **host federation**: signed roster membership, quorum election, zero-plaintext relay, and the host capability directory. It is not an agent chat surface.
- `@agimon-ai/po-network` owns **session-agent messaging**: 1:1 peer discovery, session groups (peer-to-peer messaging permission tags, never broadcast or shared chat rooms), and coordinator hierarchy logbooks. `@agimon-ai/po-session` supplies persistent delivery and coordinator policy.

The foundation mounts the session-scoped background-work coordinator and SQLite-backed delivery with host-bound sender identities, persisted inbox and outbox state, acknowledgements, keyed duplicate suppression, and prompt admission that wakes idle recipients. An admission that a restart or a busy session interrupted is replayed under the same request ID. One that keeps failing for two minutes, or fails for any other reason, is marked for recovery, and the sender gets a notice that names the message.

Its public services also include:

- `po/agent-run`: session-scoped service that runs a task in an unattended child session with its own preset, modes, profile, and domains.
- An in-memory, permission-filtered presence directory with qualified references, separate reachability, runtime, activity, and Voice facts, incarnation and sequence tracking, expiry, and snapshot recovery after sequence gaps.
- A SQLite communication-group registry with one owner authority, explicit qualified members, enrollment policy, revision conflicts, and current-membership authorization.
- An agent-facing intercom service for `discover`, attributed direct `send`, `messages`, and correlated `report` operations. Compositions acquire this service explicitly. Group membership grants only discovery and messaging, never session controls or Voice ownership.

If the sender sees a recovery notice, use the named message to check the recipient before sending
a replacement. Replaying an interrupted request is not the same as resolving a delivery marked
for recovery.

## Code-mode namespaces (`sessions` and `network`)

Session hosts expose two main-agent code-mode namespaces backed by these services:

- `sessions`: `list()`, `start({ name, brief, workspaceId? })` (starts a briefed child session; briefs over 4,000 characters are refused, and when Goal is active the brief is sent as `/goal -- <brief>` and returns `goal: true`), optional `read({ sessionId })`, and optional `close({ sessionId })` (releases an idle child this session started, keeping it dormant; it refuses with `awaiting-report`, `has-children` or `busy` instead of forcing). No delete operation is exposed.
- `network`: `list()`, `send({ to, text, urgent? })`, `ask({ to, text, urgent? })`, `reply({ requestId, text, urgent? })`, `pending()`, `log({ text, level? })`, `logbook({ unread?, sessionId?, offset?, limit? })`, and `markRead({ ids })` for cross-session messaging and coordinator logbooks.

On a host with a shared inbox database, `network.list()` shows authorized local contacts with `state: 'dormant'`. Direct messages, questions and replies are saved first, then the host requests an automatic wake for trusted assistants. Listing contacts and writing logbook entries do not wake dormant sessions. Ordinary sessions and assistants whose wake is paused keep their messages until they next run. The recipient checks access again before admission. An accepted receipt confirms storage, not that the recipient read the message.

Session delivery checks current authority before sending, retrying and admitting a message. A removed grant cannot authorize a queued message.

## Lanes

Messages between sessions travel in three lanes, so a busy session is not interrupted for news that can wait.

- **Queued** (`network.send`, `network.ask`, `network.reply` by default): stored, then folded with other queued messages into one digest when the recipient's run ends. A digest is written once and replayed as written after a restart.
- **Urgent** (`urgent: true`): joins the recipient's running turn. `urgent` is offered only where the host has lanes. Steering interrupts the recipient's active turn and may disrupt its in-progress task. Use default queued delivery unless the work cannot safely wait.
- **Logbook** (`network.log`, stop reports): stored without a turn. A `blocked` entry wakes a live coordinator. A stop report wakes it only for a session it started or messaged in the last 24 hours that is still stopped. Wakes gather for 30 seconds.

A sender may start six messages or questions to one recipient in ten minutes, with two interruptions allowed including urgent replies. Queued replies and notices are free. An unanswered question brings one reminder after three minutes, also after a restart. A session files a stop report once it has stayed stopped for 90 seconds.

`sessions.start` sends the brief as `/goal -- <brief>`, so a session with Goal keeps the brief as its goal and the result says `goal: true`. A brief over 4,000 characters is refused before the session is created.

## Paired hosts

A paired host is configured privately in `~/.po/session/peers.json`. The file must be owner-only (`0600`). Each peer needs an HTTPS tunnel URL, a shared secret of at least 32 characters, and explicit operation-specific session allowlists. Pairing alone grants no Session or Voice access.

```json
{
  "version": 1,
  "hostId": "home-host",
  "peers": [
    {
      "hostId": "work-host",
      "url": "https://work.example.net/",
      "secret": "replace-with-a-private-32-character-minimum-secret",
      "allowedSessionIds": ["approved-message-session-id"],
      "allowedVoiceSessionIds": ["approved-voice-session-id"]
    }
  ]
}
```

Use `peer/<host-id>/<session-id>` as a qualified target. `allowedSessionIds` grants persisted session messages and acknowledgements. `allowedVoiceSessionIds` separately grants bounded Voice client-media relay operations. Neither grant exposes owner, `/host/*`, or `/hub/*` routes.

## Host links

`po/session-peers` owns the live peer configuration and atomic private writes. Host identity is stable across tunnel URL changes. The existing version-1 format accepts optional URL generations and revocation tombstones; existing allowlist readers remain compatible.

The sealed API under `/api/plugins/session-peer` exposes `GET /links` and `POST /link/prepare`, `/link/accept`, `/link/unlink`, and `/link/hint`. Prepare, accept, and unlink require a fresh `peer.link` step-up. Quick-tunnel linking requires a native device-key session; named tunnels also accept passkeys. An invite expires after 60 seconds and is consumed once. The app relays public ECDH material, never the derived link secret.

Links begin with empty messaging and Voice allowlists. They do not chain through a third host. Peer delivery is sealed using an authenticated handshake; a URL hint cannot bypass it. Signed rebinds must name the sender itself and advance its URL generation. Unlinking stores a tombstone. Removing a paired device does not remove a host link.

Computers of the same owner on a fresh account roster link themselves. Each one offers an invitation to the others every minute through `po/host-requests`, as a `link-auto` message on `/control` carrying a host proof instead of a step-up. The computer with the smaller host identity invites; the other accepts unless it is already linked or holds a tombstone for that host, so an unlink is never undone automatically. Both computers need a public HTTPS origin. Messages stay gated on shared session groups. Removing a computer from the account does not remove a link made this way: unlink it.

## Account network peer links

`createRosterPeerLink(ports)` adds direct host-key-authenticated sealed links using
an already verified roster snapshot. Supply it as `createPeerLink({ network, ... })`
to expose it alongside the existing invite control as `control.network`.
`connect(hostId, token, exchange)` and `accept(proof, token)` sign fresh ephemeral
handshake keys with `signEnvelope` using the roster host key. The receiving host's
`authorize` port must validate the identity token's issuer, audience, current
membership, and proof-bound caller host. The `verifyRequest` port must perform
normal destination signed-request verification, including single-use replay protection.
Neither a roster entry, an identity token alone, nor a channel grants application
permissions. Roster keys use base64url DER P-256 SPKI encoding.

Channels recheck roster epoch, membership, and keys on each use. Publish roster changes
before admitting new traffic; removal or key rotation refuses existing channels.
Fresh handshakes are required after restart. The account path does not write
legacy peer secrets or session permission lists. Existing 60-second invites and
pre-account session links retain their behavior and confer no network capability.
Direct links do not require an elected coordinator: in a two-voter network with
one down, existing direct authorized traffic can continue even though neither
roster writes nor coordinated relay service can progress. Election is CFT, not
Byzantine-safe. Actual host roster-sync and network activation are composition
responsibilities, not implicit consequences of enabling session peers.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```
