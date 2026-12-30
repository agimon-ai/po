import type { PoHostProcessService } from '@agimon-ai/po-contract';
import type { PoSessionCommunicationEndpoint } from '@agimon-ai/po-core/hubChannel';
import { getOrThrow, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, eq, gte, count, lt, inArray } from 'drizzle-orm';
import { type Path, Effect, PartitionedSemaphore, type Fiber } from 'effect';

import { NetworkOperationError } from '../../dataTypes/NetworkOperationError';
import { networkDrizzle } from '../networkDatabase';
import { sendSealedPeerEnvelope } from '../sealedPeerChannel';
import {
  MAX_CLOCK_SKEW_MS,
  PEER_HEADER,
  PEER_ROUTE,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  parseSessionPeerConfig,
  peerConfigModeIsPrivate,
  peerReplayExpiry,
  peerReplayOverflow,
  peerRequestSignature,
  sessionPeerConfigPath,
  validId,
  type SessionPeer,
  type SessionPeerConfig,
  type SessionPeerReplayGuardAsync,
} from './config';
import { equalSignatures, sha256, signPeerPayload, type PeerHashCrypto, type PeerTransportCrypto } from './crypto';

/** chord IO context, reached through po-core so this package needs no direct dependency. */
type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface RemoteSessionReference {
  readonly hostId: string;
  readonly sessionId: string;
}

export interface SessionPeerEnvelope {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly type: string;
  readonly payload: unknown;
}

type FileModeHost = Pick<PoHostProcessService, 'fileMode'>;

async function readOptionalFileMode(file: string, hostProcess?: FileModeHost): Promise<number | undefined> {
  if (!hostProcess?.fileMode) return undefined;
  try {
    return await hostProcess.fileMode(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Reads operator-provisioned peers. Invalid or unreadable config fails closed. */
export async function readSessionPeerConfigAsync(
  path: Path.Path,
  fs: FileSystem,
  homeDirectory: string,
  context: IoContext,
  environment: Readonly<Record<string, string | undefined>> = {},
  hostProcess?: FileModeHost,
): Promise<SessionPeerConfig | undefined> {
  const file = sessionPeerConfigPath(path, homeDirectory, environment);
  // Missing or invalid configuration disables peers. Propagate unexpected I/O failures.
  const mode = await readOptionalFileMode(file, hostProcess);
  if (mode !== undefined && !peerConfigModeIsPrivate(mode)) return undefined;
  const text = await readTextIfExists(fs, file, context);
  return text === undefined ? undefined : parseSessionPeerConfig(text);
}

/**
 * Creates a directory tree, giving each directory it creates owner-only access, the way
 * `mkdirSync(directory, { recursive: true, mode: 0o700 })` does. Existing directories keep their mode.
 */
export async function ensurePrivateDirectory(
  path: Path.Path,
  fs: FileSystem,
  directory: string,
  context: IoContext,
): Promise<void> {
  const missing: string[] = [];
  for (let current = path.resolve(directory); !getOrThrow(await fs.exists(current, context));) {
    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (missing.length === 0) return;
  getOrThrow(await fs.createDir(directory, { recursive: true }, context));
  if (fs.setMode !== undefined) {
    for (const created of missing) getOrThrow(await fs.setMode(created, 0o700, context));
  }
}

/** `peer/<host-id>/<session-id>` is the only remote target spelling. */
export function parseRemoteSessionReference(value: string): RemoteSessionReference | undefined {
  const match = /^peer\/([^/]+)\/([^/]+)$/u.exec(value);
  return match && validId(match[1]) && validId(match[2]) ? { hostId: match[1], sessionId: match[2] } : undefined;
}

export function peerSessionReference(hostId: string, sessionId: string): string {
  if (!validId(hostId) || !validId(sessionId))
    throw new TypeError('Remote host and session identifiers must be safe opaque IDs.');
  return `peer/${hostId}/${sessionId}`;
}

function signature(
  secret: string,
  method: string,
  pathname: string,
  timestamp: string,
  body: string,
  hostCrypto: PeerTransportCrypto,
): string {
  const digest = sha256(body, 'base64url', hostCrypto);
  return signPeerPayload(secret, `${method}\n${pathname}\n${timestamp}\n${digest}`, hostCrypto);
}

export function peerRequestHeaders(
  sourceHostId: string,
  peer: SessionPeer,
  method: string,
  pathname: string,
  body: string,
  now: number | undefined,
  hostCrypto: PeerTransportCrypto,
): Headers {
  if (!validId(sourceHostId)) throw new TypeError('Source host identity must be a safe opaque ID.');
  const timestamp = String(now ?? Date.now());
  return new Headers({
    'content-type': 'application/json',
    [PEER_HEADER]: sourceHostId,
    [TIMESTAMP_HEADER]: timestamp,
    [SIGNATURE_HEADER]: signature(peer.secret, method, pathname, timestamp, body, hostCrypto),
  });
}

export const PO_PEER_REPLAY_CONTRACT = defineServiceContract<SessionPeerReplayGuardAsync>()('po/peer-replay', {
  scope: 'host',
  description: 'Atomically admit authenticated peer requests once within their replay window.',
});

/** Persists accepted signatures in the borrowed, migrated host database. */
export async function createPeerReplayGuardAsync(database: ScopedPoDbNamespace): Promise<SessionPeerReplayGuardAsync> {
  const store = networkDrizzle(database);
  const admitResult: SessionPeerReplayGuardAsync['admitResult'] = async (request, now = Date.now()) => {
    const supplied = peerRequestSignature(request);
    if (!supplied) return 'replayed';
    // Verified requests always carry both headers. Legacy guard callers supply only a signature.
    const hostId = request.headers.get(PEER_HEADER) ?? '';
    const sentAt = Number(request.headers.get(TIMESTAMP_HEADER) ?? now);
    if (!Number.isSafeInteger(sentAt) || Math.abs(now - sentAt) > MAX_CLOCK_SKEW_MS) return 'replayed';
    // Reject known live signatures without contending for the writer. A miss never
    // authorizes a request: the transaction rechecks after serializing writers.
    const table = store.tables.replays;
    const live = and(eq(table.signature, supplied), gte(table.expires_at, now));
    const seen = await store.db.select({ signature: table.signature }).from(table).where(live);
    if (seen.length) return 'replayed';
    return database.transaction(async (tx) => {
      const q = networkDrizzle(tx);
      const {
        db,
        tables: { replays: r, replayMeta: m },
      } = q;
      // Serialize the host quota across peers. SQLite takes the writer lock on prune.
      await q.variant({
        default: async () => {},
        postgres: async ({ db, tables: { replayMeta } }) => {
          await db.select({ id: replayMeta.id }).from(replayMeta).where(eq(replayMeta.id, 1)).for('update');
        },
      });
      const expired = db
        .select({ signature: r.signature })
        .from(r)
        .where(lt(r.expires_at, now))
        .orderBy(r.expires_at, r.signature)
        .limit(100);
      const removed = await db.delete(r).where(inArray(r.signature, expired)).returning({ signature: r.signature });
      const [meta] = await db.select().from(m).where(eq(m.id, 1));
      if (!meta) throw new Error('Missing peer replay metadata');
      async function size(where?: ReturnType<typeof eq>) {
        const [row] = await db.select({ n: count() }).from(r).where(where);
        return row!.n;
      }
      const total = meta.total === null ? await size() : Number(meta.total) - removed.length;
      let result: 'accepted' | 'replayed' | 'capacity_exceeded' = 'replayed';
      if (!(await size(eq(r.signature, supplied)))) {
        if (peerReplayOverflow(total + 1) || (await size(eq(r.host_id, hostId))) >= 1000) result = 'capacity_exceeded';
        else {
          const values = { signature: supplied, expires_at: peerReplayExpiry(sentAt), host_id: hostId };
          const inserted = await db
            .insert(r)
            .values(values)
            .onConflictDoNothing()
            .returning({ signature: r.signature });
          if (inserted.length) result = 'accepted';
        }
      }
      const next = total + Number(result === 'accepted');
      if (meta.total !== next) await db.update(m).set({ total: next }).where(eq(m.id, 1));
      return result;
    });
  };
  return {
    admitResult,
    async admit(request, now) {
      return (await admitResult(request, now)) === 'accepted';
    },
  };
}

export function verifyPeerRequest(
  config: SessionPeerConfig,
  request: Request,
  body: string,
  now: number | undefined,
  hostCrypto: PeerTransportCrypto,
): SessionPeer | undefined {
  const currentTime = now ?? Date.now();
  const hostId = request.headers.get(PEER_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  const supplied = request.headers.get(SIGNATURE_HEADER);
  if (!hostId || !timestamp || !supplied || !/^\d{1,16}$/u.test(timestamp)) return undefined;
  const sentAt = Number(timestamp);
  if (!Number.isSafeInteger(sentAt) || Math.abs(currentTime - sentAt) > MAX_CLOCK_SKEW_MS) return undefined;
  const peer = config.peers.find((candidate) => candidate.hostId === hostId);
  if (!peer) return undefined;
  const expected = new TextEncoder().encode(
    signature(peer.secret, request.method, new URL(request.url).pathname, timestamp, body, hostCrypto),
  );
  const actual = new TextEncoder().encode(supplied);
  return equalSignatures(actual, expected, hostCrypto) ? peer : undefined;
}

function envelopeOf(value: unknown): SessionPeerEnvelope | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return validId(record.sourceSessionId) &&
    validId(record.targetSessionId) &&
    typeof record.type === 'string' &&
    record.type !== ''
    ? {
        sourceSessionId: record.sourceSessionId,
        targetSessionId: record.targetSessionId,
        type: record.type,
        payload: record.payload,
      }
    : undefined;
}

export function parseSessionPeerEnvelope(value: unknown): SessionPeerEnvelope | undefined {
  return envelopeOf(value);
}

// Shared across session endpoints of one host. Only one extra wave may wait for permits;
// the durable outbox retries rejected submissions, not a fiber per rejection.
export function createPeerSendBudget() {
  return {
    sends: PartitionedSemaphore.makeUnsafe<string>({ permits: 8 }),
    pending: new Map<string, Set<string | symbol>>(),
    scheduled: 0,
  };
}

/** Adds asynchronous tunnel publication to a host-bound local communication endpoint. */
export function createPeerCommunication(options: {
  readonly budget?: ReturnType<typeof createPeerSendBudget>;
  readonly runSend: (work: Effect.Effect<void>) => Fiber.Fiber<void>;
  readonly local: PoSessionCommunicationEndpoint;
  /** Read once by the caller, for example with readSessionPeerConfigAsync. */
  readonly config: SessionPeerConfig | undefined | (() => SessionPeerConfig | undefined);
  readonly hostCrypto: PeerTransportCrypto;
  readonly onError?: (error: unknown) => void;
  /** Rechecked after the asynchronous handshake, immediately before transport send. */
  readonly canPublish?: (target: string, type: string, payload: unknown) => boolean;
  readonly fetch?: typeof fetch;
}): PoSessionCommunicationEndpoint {
  const current = (): SessionPeerConfig | undefined =>
    typeof options.config === 'function' ? options.config() : options.config;
  const budget = options.budget ?? createPeerSendBudget();
  const { sends, pending } = budget;
  const send = options.fetch ?? fetch;
  const active = new Set<Fiber.Fiber<void>>();
  let closed = false;
  return {
    sessionId: options.local.sessionId,
    publish(target, type, payload) {
      if (closed) return false;
      const remote = parseRemoteSessionReference(target);
      if (!remote) return options.local.publish(target, type, payload);
      if (options.canPublish?.(target, type, payload) === false) return false;
      const config = current();
      const peer = config?.peers.find((candidate) => candidate.hostId === remote.hostId);
      // Pairing is not a grant. Outbound delivery needs the same explicit target
      // allowlist that the receiver enforces for inbound envelopes.
      if (!config || !peer || (!peer.linkGeneration && !peer.allowedSessionIds.includes(remote.sessionId)))
        return false;
      const ids = pending.get(peer.hostId) ?? new Set<string | symbol>();
      const delivery = payload as { deliveryId?: unknown; state?: unknown } | null;
      const key =
        typeof delivery?.deliveryId === 'string'
          ? JSON.stringify([
              config.hostId,
              options.local.sessionId,
              target,
              type,
              delivery.deliveryId,
              type === 'po/session-delivery/ack' ? delivery.state : undefined,
            ])
          : Symbol();
      if (ids.has(key)) return true;
      if (ids.size >= 2 || budget.scheduled >= sends.capacity * 2) return false;

      const isCurrent = () =>
        !closed &&
        options.canPublish?.(target, type, payload) !== false &&
        current()?.peers.some(
          (entry) =>
            entry.hostId === peer.hostId &&
            entry.secret === peer.secret &&
            entry.linkGeneration === peer.linkGeneration &&
            entry.url === peer.url &&
            (entry.linkGeneration !== undefined || entry.allowedSessionIds.includes(remote.sessionId)),
        ) === true;
      const work = Effect.tryPromise({
        catch: (cause) => new NetworkOperationError({ cause }),
        try: async (signal) => {
          if (!isCurrent()) return;
          const envelope = {
            sourceSessionId: options.local.sessionId,
            targetSessionId: remote.sessionId,
            type,
            payload,
          };
          if (peer.linkGeneration) {
            await sendSealedPeerEnvelope({
              config,
              peer,
              envelope,
              hostCrypto: options.hostCrypto,
              isCurrent,
              fetch: (input, init) => send(input, { ...init, signal }),
            });
            return;
          }
          const body = JSON.stringify(envelope);
          const response = await send(new URL(PEER_ROUTE, peer.url), {
            method: 'POST',
            headers: peerRequestHeaders(config.hostId, peer, 'POST', '/inbox', body, Date.now(), options.hostCrypto),
            body,
            signal,
          });
          await response.body?.cancel();
          if (!response.ok) throw new Error(`Peer inbox returned ${response.status}`);
        },
      }).pipe(
        Effect.timeout('30 seconds'),
        Effect.catch((error) => Effect.sync(() => options.onError?.(error))),
        sends.withPermit(peer.hostId),
      );
      const fiber = options.runSend(work);
      budget.scheduled++;
      ids.add(key);
      pending.set(peer.hostId, ids);
      active.add(fiber);
      fiber.addObserver(() => {
        budget.scheduled--;
        ids.delete(key);
        if (!ids.size) pending.delete(peer.hostId);
        active.delete(fiber);
      });
      return true;
    },
    subscribe: (type, listener) => options.local.subscribe(type, listener),
    onPeerReady: (listener) => options.local.onPeerReady(listener),
    onRegistered: options.local.onRegistered?.bind(options.local),
    describePeer: (id) => (parseRemoteSessionReference(id) ? undefined : options.local.describePeer?.(id)),
    close() {
      if (closed) return;
      closed = true;
      for (const fiber of active) fiber.interruptUnsafe();
      options.local.close();
    },
  };
}

export type { PeerHashCrypto, PeerTransportCrypto };
export {
  parseSessionPeerConfig,
  peerConfigModeIsPrivate,
  peerReplayExpiry,
  peerReplayOverflow,
  peerRequestSignature,
  sessionPeerConfigPath,
  type SessionPeer,
  type SessionPeerConfig,
  type SessionPeerReplayGuardAsync,
} from './config';

export function peerCapacityResponse(): Response {
  return Response.json({ error: 'capacity_exceeded' }, { status: 503, headers: { 'Retry-After': '1' } });
}
