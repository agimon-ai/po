import { isPoHeadlessPromptAdmissionError } from '@agimon-ai/po-core/headless';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Clock, Deferred, Effect, Exit, Queue, Scope } from 'effect';

import type { InboxRow, OutboxRow, DeliveryStorage } from './type';
import {
  PO_SESSION_DELIVERY_CONTRACT,
  SESSION_DIGEST_KIND,
  type PoSessionDeliveryInboxState,
  type PoSessionDeliveryMetadata,
  type PoSessionDeliveryMode,
  type PoSessionDeliveryRequest,
  type PoSessionDeliveryService,
  type PoSessionDigestRequest,
  type PoSessionInboxEntry,
  type PoSessionInboxQuery,
  type PoSessionOpenAskCandidatePage,
  type PoSessionOutboxEntry,
  type PoSessionOutboxEnvelope,
  type PoSessionSentEntry,
  type SessionDeliveryServiceOptions,
} from './type';

const PAGE_SIZE = 32;
const DELIVERY_EVENT = 'po/session-delivery/envelope';
const ACK_EVENT = 'po/session-delivery/ack';
const DEFAULT_DELIVERY: PoSessionDeliveryMode = 'prompt';
const DEFAULT_ADMISSION_RETRY = { everyMs: 5_000, forMs: 120_000 };
const INBOX_STATES = new Set<PoSessionDeliveryInboxState>([
  'accepted',
  'admitting',
  'admitted',
  'recovery_required',
  'revoked',
]);

interface DeliveryEnvelope {
  readonly deliveryId: string;
  readonly kind: string;
  readonly prompt: string;
  readonly delivery: PoSessionDeliveryMode;
  readonly metadata: PoSessionDeliveryMetadata;
}

type AdmissionHold = NonNullable<PoSessionOutboxEntry['heldAtAdmission']>;
const ADMISSION_HOLDS = new Set<AdmissionHold>([
  'switch_failed',
  'switch_pending',
  'stopped',
  'paused',
  'locked',
  'queued',
]);
interface DeliveryAck {
  readonly heldAtAdmission?: AdmissionHold;
  readonly deliveryId: string;
  readonly state: PoSessionDeliveryInboxState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMode(value: unknown): value is PoSessionDeliveryMode {
  return value === 'prompt' || value === 'steer' || value === 'followUp';
}

function metadataOf(value: unknown): PoSessionDeliveryMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const metadata: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined;
    metadata[key] = item;
  }
  return metadata;
}

function envelopeOf(value: unknown): DeliveryEnvelope | undefined {
  if (!isRecord(value)) return undefined;
  const metadata = metadataOf(value.metadata);
  if (
    typeof value.deliveryId !== 'string' ||
    !value.deliveryId ||
    typeof value.kind !== 'string' ||
    !value.kind ||
    typeof value.prompt !== 'string' ||
    !isMode(value.delivery) ||
    metadata === undefined ||
    // Only the host can deposit a one-off grant, by copying the committed outbox row.
    metadata.localAuthBasis === 'approved'
  ) {
    return undefined;
  }
  return {
    deliveryId: value.deliveryId,
    kind: value.kind,
    prompt: value.prompt,
    delivery: value.delivery,
    metadata,
  };
}

function ackOf(value: unknown): DeliveryAck | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.deliveryId !== 'string' ||
    typeof value.state !== 'string' ||
    !INBOX_STATES.has(value.state as PoSessionDeliveryInboxState)
  ) {
    return undefined;
  }
  const hold = value.heldAtAdmission as AdmissionHold;
  return {
    deliveryId: value.deliveryId,
    state: value.state as PoSessionDeliveryInboxState,
    ...(value.state === 'admitted' && ADMISSION_HOLDS.has(hold) ? { heldAtAdmission: hold } : {}),
  };
}

function normalizedMetadata(metadata: PoSessionDeliveryMetadata | undefined): PoSessionDeliveryMetadata {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (value !== undefined) normalized[key] = value;
  }
  return normalized;
}

function matchesMetadata(entry: PoSessionDeliveryMetadata, query: PoSessionDeliveryMetadata | undefined): boolean {
  return Object.entries(query ?? {}).every(([key, value]) => value === undefined || entry[key] === value);
}

function sameMetadata(left: PoSessionDeliveryMetadata, right: PoSessionDeliveryMetadata): boolean {
  return matchesMetadata(left, right) && matchesMetadata(right, left);
}

function inboxEntryOf(row: InboxRow): PoSessionInboxEntry {
  return {
    deliveryId: row.delivery_id,
    senderKey: row.sender_key,
    recipientKey: row.recipient_key,
    kind: row.kind,
    prompt: row.prompt,
    delivery: row.delivery_mode,
    metadata: JSON.parse(row.metadata_json) as PoSessionDeliveryMetadata,
    state: row.state,
    createdAt: Number(row.created_at),
    consumed: row.consumed_at !== null,
  };
}

function outboxEntryOf(row: Omit<OutboxRow, 'prompt' | 'delivery_mode'>): PoSessionOutboxEntry {
  return {
    deliveryId: row.delivery_id,
    recipientKey: row.recipient_key,
    kind: row.kind,
    metadata: JSON.parse(row.metadata_json) as PoSessionDeliveryMetadata,
    state: row.state,
    ...(row.held_at_admission ? { heldAtAdmission: row.held_at_admission } : {}),
    ...(row.recipient_state === null ? {} : { recipientState: row.recipient_state }),
  };
}

function validateRecipient(key: string) {
  if (!key.trim() || key !== key.trim())
    throw new TypeError('Session delivery requires a trimmed, non-empty recipient key.');
}

/** Opens and starts one durable delivery endpoint. */
export async function createSessionDeliveryService(
  options: SessionDeliveryServiceOptions,
): Promise<PoSessionDeliveryService> {
  return startService(options);
}

async function startService(
  options: SessionDeliveryServiceOptions,
  handoff?: () => void,
): Promise<PoSessionDeliveryService> {
  validateRecipient(options.recipientKey);
  const sessionKey = options.recipientKey;
  const { storage: database } = options;
  try {
    await database.recover(sessionKey, Date.now());
  } catch (error) {
    await database.close?.();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }

  let closed = false;
  let closing: Promise<void> | undefined;
  const waiters = new Map<string, Set<Deferred.Deferred<void>>>();
  const wakeWaiters = (deliveryId: string): void => {
    for (const waiter of waiters.get(deliveryId) ?? []) Deferred.doneUnsafe(waiter, Effect.void);
  };
  const terminal = (state: PoSessionDeliveryInboxState | undefined): boolean =>
    state === 'admitted' || state === 'recovery_required' || state === 'revoked';

  const pending = new Set<Promise<unknown>>();
  /** Reports a failure the service absorbed. Shutdown noise after close() is not one. */
  const report = (error: unknown): void => {
    if (!closed) options.onError(error);
  };
  /** Retain in-flight work through shutdown, without changing its result for callers. */
  const track = <A>(work: Promise<A>): Promise<A> => {
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  };
  const authorized = async (peerKey: string, metadata?: PoSessionDeliveryMetadata): Promise<boolean> =>
    (await options.authorizePeer(peerKey, metadata)) === true;
  const localState = (key: string) => (!key.startsWith('peer/') ? options.approvedLocal?.state(key) : undefined);
  // One-off approval belongs to the exact committed local action, not the peer or the
  // metadata. A different sender, recipient, text, mode or revoked row cannot reuse it.
  const authorizedInbox = async (row: InboxRow, metadata: PoSessionDeliveryMetadata) => {
    if (metadata.localAuthBasis !== 'approved') return authorized(row.sender_key, metadata);
    if (!localState(row.sender_key)) return false;
    return database.approved(row, sessionKey);
  };

  const publishAck = (
    deliveryId: string,
    senderKey: string,
    state: PoSessionDeliveryInboxState,
    heldAtAdmission?: AdmissionHold | null,
  ): void => {
    const ack = { deliveryId, state, ...(heldAtAdmission ? { heldAtAdmission } : {}) } satisfies DeliveryAck;
    if (!options.communication.publish(senderKey, ACK_EVENT, ack) && !senderKey.startsWith('peer/')) {
      options.approvedLocal?.acknowledge(senderKey, ack);
    }
  };

  const readInboxRow = (deliveryId: string): Promise<InboxRow | undefined> => database.inbox(sessionKey, deliveryId);

  /** Tells the host a delivery was not read. The durable state is authoritative; an observer cannot change it. */
  const undeliverable = (row: InboxRow, error: unknown): void => {
    try {
      options.onUndeliverable?.(inboxEntryOf(row), error);
    } catch (failure) {
      report(failure);
    }
  };

  /** The first member from each sender of a digest, in the digest's order. */
  const digestSenders = async (digest: InboxRow): Promise<InboxRow[]> => {
    const { members } = JSON.parse(digest.metadata_json) as PoSessionDeliveryMetadata;
    const seen = new Set<string>();
    const first: InboxRow[] = [];
    for (const id of JSON.parse(members ?? '[]') as string[]) {
      const member = await readInboxRow(id);
      if (!member || seen.has(member.sender_key)) continue;
      seen.add(member.sender_key);
      first.push(member);
    }
    return first;
  };

  const retry = options.admissionRetry ?? DEFAULT_ADMISSION_RETRY;
  const lifetime = Scope.makeUnsafe();
  const withClock = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    options.clock ? Effect.provideService(work, Clock.Clock, options.clock) : work;
  const now = () => Effect.runSync(withClock(Clock.currentTimeMillis));

  // While admitting, updated_at anchors the first refusal. Startup resets interrupted
  // admissions to accepted, granting a fresh retry window without retaining IDs.
  let retryAt = Infinity;
  let latestRefusal = -Infinity;
  const admit = async (deliveryId: string, from: 'accepted' | 'admitting'): Promise<void> => {
    const attempt = async () => {
      if (closed) return;
      const row = await database.claim(sessionKey, deliveryId, from, now());

      if (!row) return;
      // A digest is this session's own row: there is no peer to authorize or acknowledge.
      const digest = row.kind === SESSION_DIGEST_KIND;
      let held: AdmissionHold | undefined;
      if (from === 'accepted' && !digest) publishAck(deliveryId, row.sender_key, 'admitting');
      try {
        const parsedMetadata = JSON.parse(row.metadata_json) as PoSessionDeliveryMetadata;
        let admitText = row.prompt;
        let admitMetadata = parsedMetadata;
        if (digest) {
          const revokeDigest = async () => {
            await database.finish('revoked', Date.now(), sessionKey, deliveryId);
            options.onDigestRevoked?.(deliveryId);
          };
          let memberIds: unknown;
          try {
            memberIds = typeof parsedMetadata.members === 'string' ? JSON.parse(parsedMetadata.members) : undefined;
          } catch {
            memberIds = undefined;
          }
          if (
            !Array.isArray(memberIds) ||
            memberIds.length === 0 ||
            !memberIds.every((id): id is string => typeof id === 'string' && id.trim() !== '')
          ) {
            await revokeDigest();
            return;
          }
          const authorizedMembers: PoSessionInboxEntry[] = [];
          for (const memberId of memberIds) {
            const memberRow = await readInboxRow(memberId);
            if (!memberRow) {
              // Missing member row cannot be verified: fail closed.
              await revokeDigest();
              return;
            }
            const memberMeta = JSON.parse(memberRow.metadata_json) as PoSessionDeliveryMetadata;
            if (await authorizedInbox(memberRow, memberMeta)) {
              authorizedMembers.push(inboxEntryOf(memberRow));
            }
          }
          if (authorizedMembers.length === 0 || !options.rebuildDigest) {
            await revokeDigest();
            return;
          }
          const rebuilt = await options.rebuildDigest(inboxEntryOf(row), authorizedMembers);
          if (!rebuilt) {
            await revokeDigest();
            return;
          }
          admitText = rebuilt.prompt;
          admitMetadata = rebuilt.metadata;
        } else if (!(await authorizedInbox(row, parsedMetadata))) {
          await database.finish('revoked', Date.now(), sessionKey, deliveryId);
          publishAck(deliveryId, row.sender_key, 'revoked');
          return;
        }
        const receipt = await options.admitPrompt(admitText, row.delivery_mode, deliveryId, admitMetadata, {
          senderKey: row.sender_key,
          kind: row.kind,
        });
        held = receipt?.heldAtAdmission;
      } catch (error) {
        const time = now();
        if (
          isPoHeadlessPromptAdmissionError(error) &&
          time < (from === 'accepted' ? time : Number(row.updated_at)) + retry.forMs
        ) {
          if (from === 'accepted') await database.finish('admitting', time, sessionKey, deliveryId);
          latestRefusal = time;
          retryAt = Math.min(retryAt, time + retry.everyMs);
          return;
        }
        if (digest) {
          // Its members are consumed already, so it is never given up: it waits for readmit().
          await database.finish('accepted', Date.now(), sessionKey, deliveryId);
          for (const member of await digestSenders(row)) undeliverable(member, error);
          return;
        }
        await database.finish('recovery_required', Date.now(), sessionKey, deliveryId);
        publishAck(deliveryId, row.sender_key, 'recovery_required');
        undeliverable({ ...row, state: 'recovery_required' }, error);
        return;
      }
      await database.finish('admitted', Date.now(), sessionKey, deliveryId, held ?? null);

      if (!digest) publishAck(deliveryId, row.sender_key, 'admitted', held);
    };
    await attempt().catch(async (error: unknown) => {
      report(error);
      try {
        const row = await readInboxRow(deliveryId);
        if (row?.state !== 'admitting') return;
        if (row.kind === SESSION_DIGEST_KIND) {
          await database.finish('accepted', Date.now(), sessionKey, deliveryId);
          return;
        }
        await database.finish('recovery_required', Date.now(), sessionKey, deliveryId);
        try {
          publishAck(deliveryId, row.sender_key, 'recovery_required');
        } catch (failure) {
          // The durable state is authoritative; readiness replay can request another acknowledgement.
          report(failure);
        }
      } catch (failure) {
        // A database failure remains recoverable on restart when the schema can be opened again.
        report(failure);
      }
    });
  };

  // Postgres assigns identity values before commit. Serialize appends for this endpoint so
  // the admission cursor cannot advance past an earlier, still uncommitted envelope or digest.
  let appended = Promise.resolve();
  const appendInbox = (write: () => Promise<void>) => {
    const result = appended.then(write);
    appended = result.catch(() => undefined);
    return result;
  };
  // Only readmit rewinds the cursor: failed digests must not spin on normal refill.
  const admissions = Effect.runSync(Queue.bounded<string>(PAGE_SIZE));
  const inboxWakes = Effect.runSync(Queue.sliding<void>(1));
  const wakeInbox = () => Queue.offerUnsafe(inboxWakes, undefined);
  let rewind = false;
  const workInbox = Effect.gen(function* () {
    let cursor = 0;
    let retryCursor = 0;
    let retryCutoff: number | undefined;
    while (!closed) {
      if (Queue.sizeUnsafe(admissions) === 0) {
        // Alternate one durable retry page with one fresh page. Freeze the cutoff
        // so arrivals cannot extend a retry pass or retry before their first delay.
        if (retryCutoff === undefined && now() >= retryAt) {
          retryCutoff = now() - retry.everyMs;
          retryCursor = 0;
          // Younger refusals are not eligible yet; keep a wake for the next pass.
          retryAt = latestRefusal > retryCutoff ? now() + retry.everyMs : Infinity;
        }
        if (retryCutoff !== undefined) {
          const cutoff = retryCutoff;
          const rows = yield* Effect.promise(() =>
            database
              .inboxPage(sessionKey, 'admitting', retryCursor, PAGE_SIZE, cutoff)

              .catch((error: unknown) => {
                report(error);
                return undefined;
              }),
          ).pipe(Effect.uninterruptible);
          if (!rows) {
            yield* Effect.sleep(1000);
            continue;
          }
          for (const row of rows) {
            if (closed) return;
            retryCursor = row.entry_seq;
            yield* Effect.promise(() => admit(row.delivery_id, 'admitting')).pipe(Effect.uninterruptible);
          }
          if (rows.length < PAGE_SIZE) retryCutoff = undefined;
        }
        if (rewind) {
          cursor = 0;
          rewind = false;
        }
        const rows = yield* Effect.promise(() =>
          database
            .inboxPage(sessionKey, 'accepted', cursor, PAGE_SIZE)

            .catch((error: unknown) => {
              report(error);
              return undefined;
            }),
        ).pipe(Effect.uninterruptible);
        if (!rows) {
          yield* Effect.sleep(1000);
          continue;
        }
        for (const row of rows) {
          Queue.offerUnsafe(admissions, row.delivery_id);
          cursor = row.entry_seq;
        }
      }
      if (closed) break;
      if (Queue.sizeUnsafe(admissions)) {
        const id = yield* Queue.take(admissions);
        yield* Effect.promise(() => admit(id, 'accepted')).pipe(Effect.uninterruptible);
      } else if (retryCutoff !== undefined) continue;
      else if (retryAt !== Infinity) {
        yield* Queue.take(inboxWakes).pipe(Effect.timeoutOption(Math.max(0, retryAt - now())));
      } else yield* Queue.take(inboxWakes);
    }
  });

  const receiveEnvelope = async (
    senderKey: string,
    value: unknown,
  ): Promise<PoSessionDeliveryInboxState | undefined> => {
    if (closed) return undefined;
    const envelope = envelopeOf(value);
    // The digest kind is this session's own: a peer cannot plant one.
    if (
      !envelope ||
      envelope.kind === SESSION_DIGEST_KIND ||
      !(await authorized(senderKey, envelope.metadata)) ||
      closed
    )
      return undefined;
    await appendInbox(() =>
      database.accept({
        session_key: sessionKey,
        delivery_id: envelope.deliveryId,
        sender_key: senderKey,
        recipient_key: options.recipientKey,
        kind: envelope.kind,
        prompt: envelope.prompt,
        delivery_mode: envelope.delivery,
        metadata_json: JSON.stringify(envelope.metadata),
        created_at: Date.now(),
      }),
    );
    const current = await readInboxRow(envelope.deliveryId);
    if (!current) return undefined;
    const sameEnvelope =
      current.sender_key === senderKey &&
      current.recipient_key === options.recipientKey &&
      current.kind === envelope.kind &&
      current.prompt === envelope.prompt &&
      current.delivery_mode === envelope.delivery &&
      sameMetadata(JSON.parse(current.metadata_json) as PoSessionDeliveryMetadata, envelope.metadata);
    if (!sameEnvelope) return undefined;
    publishAck(envelope.deliveryId, current.sender_key, current.state, current.held_at_admission);
    if (current.state === 'accepted') wakeInbox();
    return current.state;
  };

  const receiveAck = async (recipientKey: string, value: unknown): Promise<void> => {
    const ack = ackOf(value);
    if (closed || !ack) return;
    const changed = await database.ack(
      sessionKey,
      ack.deliveryId,
      recipientKey,
      ack.state,
      Date.now(),
      ack.heldAtAdmission ?? null,
    );

    if (changed && terminal(ack.state)) {
      wakeWaiters(ack.deliveryId);
      wakeOutbox();
    }
  };

  // The shared inbox is durable before any wake. Admission still checks authorization on the recipient.
  let initialOutboxPass = true;
  const deposit = async (row: OutboxRow, approved = false): Promise<void> => {
    const target = row.recipient_key;
    if (row.state === 'queued') {
      await database.deposit(sessionKey, row.delivery_id, Date.now());
    }
    // A lost acknowledgement or a later, non-overlapping wake can already have advanced this row.
    const stored = await database.inbox(target, row.delivery_id, sessionKey);

    if (
      stored &&
      stored.recipient_key === target &&
      stored.kind === row.kind &&
      stored.prompt === row.prompt &&
      stored.delivery_mode === row.delivery_mode &&
      stored.metadata_json === row.metadata_json
    ) {
      await receiveAck(target, {
        deliveryId: row.delivery_id,
        state: stored.state,
        ...(stored.held_at_admission && { heldAtAdmission: stored.held_at_admission }),
      });
      // A retry for another peer must not continually wake a paused recipient.
      if (!closed && stored.state === 'accepted' && (row.state === 'queued' || initialOutboxPass)) {
        const state = approved ? localState(target) : 'dormant';
        if (state === 'live') options.approvedLocal?.notify(target);
        if (state === 'dormant') options.onDormantDelivery?.(target, row.kind);
      }
    }
  };

  // Only live or remote peers need the retry timer. Registration wakes the outbox for dormant ones.
  const publishOutbox = async (deliveryId: string): Promise<boolean> => {
    if (closed) return false;
    const row = await database.outbox(sessionKey, deliveryId, true);

    if (!row) return false;
    const metadata = JSON.parse(row.metadata_json) as PoSessionDeliveryMetadata;
    const approved = metadata.localAuthBasis === 'approved';
    if (approved ? !localState(row.recipient_key) : !(await authorized(row.recipient_key, metadata))) {
      // A host inbox may already contain the sleeping recipient's copy. Revocation is
      // final even if the same relationship is granted again before the next run.
      await database.revoke(sessionKey, deliveryId, row.recipient_key, Date.now());

      wakeWaiters(deliveryId);
      return false;
    }
    if (closed) return false;
    if (approved || options.communication.describePeer?.(row.recipient_key)?.state === 'dormant') {
      await deposit(row, approved);
      return false;
    }
    options.communication.publish(row.recipient_key, DELIVERY_EVENT, {
      deliveryId: row.delivery_id,
      kind: row.kind,
      prompt: row.prompt,
      delivery: row.delivery_mode,
      metadata,
    } satisfies DeliveryEnvelope);
    return true;
  };

  // One worker owns every publish pass. An empty outbox waits for a wake without a timer.
  const wakes = Effect.runSync(Queue.sliding<void>(1));
  let pass = Deferred.makeUnsafe<void>();
  const wakeOutbox = () => Queue.offerUnsafe(wakes, undefined);
  const publishAllQueued = async (): Promise<void> => {
    if (closed || !registered) return;
    const completed = pass;
    wakeOutbox();
    await Effect.runPromise(Deferred.await(completed));
  };
  const workOutbox = Effect.gen(function* () {
    let unsettled = false;
    while (!closed) {
      const next = Queue.take(wakes);
      if (unsettled) yield* next.pipe(Effect.timeoutOption(1_000));
      else yield* next;
      const completed = pass;
      pass = Deferred.makeUnsafe();
      unsettled = yield* Effect.promise(async () => {
        try {
          if (closed) return false;
          // Finish this pass even under continuous inserts. Later deliveries wake the next pass.
          const end = await database.end(sessionKey);

          if (!end) return false;
          let cursor = 0;
          let retry = false;
          while (!closed) {
            const rows = await database.unsettled(sessionKey, cursor, end.entry_seq, PAGE_SIZE);

            for (const row of rows) {
              if (closed) return false;
              if (await publishOutbox(row.delivery_id)) retry = true;
              cursor = row.entry_seq;
            }
            if (rows.length < PAGE_SIZE) break;
          }
          return retry;
        } catch (error) {
          report(error);
          return true;
        } finally {
          initialOutboxPass = false;
          Deferred.doneUnsafe(completed, Effect.void);
        }
      }).pipe(Effect.uninterruptible);
    }
  });
  try {
    let recoveryCursor = 0;
    while (true) {
      const rows = await database.inboxPage(sessionKey, 'recovery_required', recoveryCursor, PAGE_SIZE);

      for (const row of rows) {
        publishAck(row.delivery_id, row.sender_key, 'recovery_required');
        recoveryCursor = row.entry_seq;
      }
      if (rows.length < PAGE_SIZE) break;
    }
    // Replace the fresh endpoint's listeners synchronously so each envelope reaches one receiver.
    handoff?.();
  } catch (error) {
    await database.close?.();
    throw error;
  }
  const releaseEnvelope = options.communication.subscribe(DELIVERY_EVENT, (senderKey, payload) => {
    void track(receiveEnvelope(senderKey, payload)).catch(report);
  });
  const releaseAck = options.communication.subscribe(ACK_EVENT, (recipientKey, payload) => {
    void track(receiveAck(recipientKey, payload)).catch(report);
  });
  const releaseReady = options.communication.onPeerReady(wakeOutbox);

  // Session packages can mount before the hub knows this session. Missing caller identity
  // at that point is not evidence that a queued message's authorization was revoked.
  let registered = false;
  const startWorkers = () => {
    if (closed || registered) return;
    registered = true;
    Effect.runSync(Effect.forkIn(withClock(workInbox), lifetime));
    Effect.runSync(Effect.forkIn(withClock(workOutbox), lifetime));
    wakeOutbox();
  };
  const unregister = options.communication.onRegistered?.(startWorkers);
  if (!options.communication.onRegistered) startWorkers();

  // List contracts return all matches, but only materialize one raw page at a time.
  async function* history<Row extends { created_at: number; delivery_id: string }>(
    read: (last: Row | undefined) => Promise<Row[]>,
  ) {
    let last: Row | undefined;
    while (true) {
      const rows: Row[] = await read(last);

      yield* rows;
      if (rows.length < PAGE_SIZE) return;
      last = rows.at(-1);
    }
  }

  return Object.freeze({
    recipientKey: options.recipientKey,
    async deliver(request: PoSessionDeliveryRequest): Promise<{ deliveryId: string }> {
      if (closed) throw new Error('Session delivery service is closed.');
      if (request.kind === SESSION_DIGEST_KIND) throw new TypeError(`Delivery kind '${request.kind}' is reserved.`);
      const deliveryId = request.deliveryId ?? crypto.randomUUID();
      const mode = request.delivery ?? DEFAULT_DELIVERY;
      if (!deliveryId.trim() || !request.recipientKey.trim() || !request.kind.trim() || !isMode(mode)) {
        throw new TypeError('Delivery id, recipient key, kind, and mode must be valid.');
      }
      const approved = request.metadata?.localAuthBasis === 'approved';
      const allowed = approved
        ? request.actionAuthorized === true && !!localState(request.recipientKey)
        : request.actionAuthorized === true || (await authorized(request.recipientKey, request.metadata));
      if (!allowed) {
        throw new Error(`Session '${request.recipientKey}' is not an authorized communication peer.`);
      }
      if (closed) throw new Error('Session delivery service is closed.');
      const metadata = normalizedMetadata(request.metadata);
      await database.queue({
        session_key: sessionKey,
        delivery_id: deliveryId,
        recipient_key: request.recipientKey,
        kind: request.kind,
        prompt: request.prompt,
        delivery_mode: mode,
        metadata_json: JSON.stringify(metadata),
        created_at: Date.now(),
      });
      const current = await database.outbox(sessionKey, deliveryId);

      if (
        !current ||
        current.recipient_key !== request.recipientKey ||
        current.kind !== request.kind ||
        current.prompt !== request.prompt ||
        current.delivery_mode !== mode ||
        !sameMetadata(JSON.parse(current.metadata_json) as PoSessionDeliveryMetadata, metadata)
      ) {
        throw new TypeError(`Delivery id '${deliveryId}' is already bound to another envelope.`);
      }
      if (request.deferPublish !== true) {
        await publishAllQueued();
      }
      return { deliveryId };
    },
    async waitForAdmission(deliveryId: string, timeoutMs = 5_000): Promise<PoSessionDeliveryInboxState | undefined> {
      if (closed) return undefined;
      const waiter = Deferred.makeUnsafe<void>();
      const entries = waiters.get(deliveryId) ?? new Set<Deferred.Deferred<void>>();
      waiters.set(deliveryId, entries);
      entries.add(waiter);
      const read = async () => {
        const row = await database.outbox(sessionKey, deliveryId);

        return row?.recipient_state ?? undefined;
      };
      const waiting = (async () => {
        try {
          const state = await read();
          if (closed || terminal(state) || timeoutMs <= 0) return state;
          await Effect.runPromise(withClock(Deferred.await(waiter).pipe(Effect.timeoutOption(timeoutMs))));
          // Re-read on timeout as well: nonterminal acknowledgements do not wake waiters.
          return closed ? state : await read();
        } finally {
          entries.delete(waiter);
          if (entries.size === 0) waiters.delete(deliveryId);
        }
      })();
      return await track(waiting);
    },
    async receive(senderKey: string, kind: string, payload: unknown) {
      if (closed) return undefined;
      if (kind === DELIVERY_EVENT) return track(receiveEnvelope(senderKey, payload));
      if (kind === ACK_EVENT) {
        await track(receiveAck(senderKey, payload));
        return 'accepted';
      }
      return undefined;
    },
    async managedMessages(
      members: readonly string[],
      query: { search?: string; sessionId?: string; offset?: number; limit?: number },
    ) {
      const results = [];
      const limit = Math.min(100, query.limit ?? 20);
      let skip = query.offset ?? 0;
      const needle = query.search?.toLowerCase() ?? '';
      let before: number | undefined;
      // Read bounded pages in stable insertion order. Decode metadata identically on SQLite and Postgres.
      while (members.length && results.length < limit) {
        const rows: {
          seq: number;
          id: string;
          sender: string;
          recipient: string;
          created_at: number;
          metadata_json: string;
        }[] = await database.messages(members, before);

        for (const row of rows) {
          if (query.sessionId && row.sender !== query.sessionId && row.recipient !== query.sessionId) continue;
          const metadata = JSON.parse(row.metadata_json) as PoSessionDeliveryMetadata;
          if (metadata.orgManager !== sessionKey || !metadata.customDetails) continue;
          const { message, kind, requestId } = JSON.parse(metadata.customDetails);
          if (typeof message !== 'string' || !message.toLowerCase().includes(needle)) continue;
          if (skip > 0) {
            skip--;
            continue;
          }
          results.push({
            id: row.id,
            from: row.sender,
            to: row.recipient,
            at: row.created_at,
            text: message,
            kind,
            requestId,
          });
          if (results.length === limit) break;
        }
        if (rows.length < 128) break;
        before = rows[rows.length - 1].seq;
      }
      return results;
    },
    async inbox(query: PoSessionInboxQuery = {}): Promise<readonly PoSessionInboxEntry[]> {
      const matches: PoSessionInboxEntry[] = [];
      for await (const row of history<InboxRow>((last) => database.history(sessionKey, last, PAGE_SIZE))) {
        if (query.kind !== undefined && row.kind !== query.kind) continue;
        if (query.state !== undefined && row.state !== query.state) continue;
        if (query.consumed !== undefined && (row.consumed_at !== null) !== query.consumed) continue;
        const entry = inboxEntryOf(row);
        if (matchesMetadata(entry.metadata, query.metadata)) matches.push(entry);
      }
      return matches;
    },
    async consume(deliveryId: string): Promise<boolean> {
      return database.consume(sessionKey, deliveryId, Date.now());
    },
    async outbox(deliveryId: string): Promise<PoSessionOutboxEntry | undefined> {
      const row = await database.outbox(sessionKey, deliveryId);

      return row && outboxEntryOf(row);
    },
    async outboxEnvelope(deliveryId: string): Promise<PoSessionOutboxEnvelope | undefined> {
      const row = await database.outbox(sessionKey, deliveryId);

      return row && { ...outboxEntryOf(row), prompt: row.prompt, delivery: row.delivery_mode };
    },
    async sent(query: { since: number; recipientKey?: string }): Promise<readonly PoSessionSentEntry[]> {
      const rows = history<OutboxRow>((last) => database.sent(sessionKey, query, last, PAGE_SIZE));

      const entries: PoSessionSentEntry[] = [];
      for await (const row of rows) entries.push({ ...outboxEntryOf(row), createdAt: Number(row.created_at) });
      return entries;
    },
    async openAskCandidatePage(query: {
      readonly kind: string;
      readonly replyKind: string;
      readonly limit?: number;
      readonly cursor?: string;
    }): Promise<PoSessionOpenAskCandidatePage> {
      const rawLimit = query.limit ?? 20;
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        throw new RangeError('limit must be an integer between 1 and 100.');
      }
      let cursor: { createdAt: number; deliveryId: string } | undefined;
      if (query.cursor !== undefined) {
        try {
          const parsed = JSON.parse(query.cursor) as Record<string, unknown>;
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            typeof parsed.createdAt !== 'number' ||
            !Number.isFinite(parsed.createdAt) ||
            typeof parsed.deliveryId !== 'string' ||
            !parsed.deliveryId
          ) {
            throw new Error('Invalid cursor.');
          }
          cursor = { createdAt: parsed.createdAt, deliveryId: parsed.deliveryId };
        } catch (error) {
          throw new TypeError('Invalid pending cursor.', { cause: error });
        }
      }
      const rows = await database.pending(sessionKey, query.kind, cursor, rawLimit + 1);

      const hasMore = rows.length > rawLimit;
      const candidates = hasMore ? rows.slice(0, rawLimit) : rows;
      const answeredIds = new Set<string>();
      const chunk = 64;
      for (let offset = 0; offset < candidates.length; offset += chunk) {
        const replyIds = candidates.slice(offset, offset + chunk).map((row) => `reply:${row.delivery_id}`);
        const replies = await database.replies(sessionKey, query.replyKind, replyIds);

        for (const reply of replies) answeredIds.add(reply.delivery_id);
      }
      const entries = candidates
        .filter((row) => !answeredIds.has(`reply:${row.delivery_id}`))
        .map((row) => ({ ...outboxEntryOf(row), createdAt: Number(row.created_at) }));
      const last = candidates[candidates.length - 1];
      const nextCursor =
        hasMore && last
          ? JSON.stringify({ createdAt: Number(last.created_at), deliveryId: last.delivery_id })
          : undefined;
      return { entries, ...(nextCursor ? { nextCursor } : {}), scanned: candidates.length };
    },
    async stageDigest(request: PoSessionDigestRequest): Promise<{ deliveryId: string }> {
      if (closed) throw new Error('Session delivery service is closed.');
      if (!request.deliveryId.trim() || request.memberIds.length === 0) {
        throw new TypeError('A digest needs a delivery id and at least one member.');
      }
      const now = Date.now();
      const metadata = { ...normalizedMetadata(request.metadata), members: JSON.stringify(request.memberIds) };
      await appendInbox(() =>
        database.digest(
          {
            session_key: sessionKey,
            delivery_id: request.deliveryId,
            sender_key: sessionKey,
            recipient_key: sessionKey,
            kind: SESSION_DIGEST_KIND,
            prompt: request.prompt,
            delivery_mode: 'followUp',
            metadata_json: JSON.stringify(metadata),
            created_at: now,
          },
          request.memberIds,
        ),
      );
      wakeInbox();
      return { deliveryId: request.deliveryId };
    },
    async readmit() {
      if (closed) return;
      rewind = true;
      wakeInbox();
    },
    async record(entry: { recipientKey: string; kind: string }): Promise<void> {
      if (closed) throw new Error('Session delivery service is closed.');
      if (!entry.recipientKey.trim() || !entry.kind.trim()) {
        throw new TypeError('A record needs a recipient key and a kind.');
      }
      const now = Date.now();
      // Settled from the start: sent() lists it and nothing ever publishes it.
      await database.record(sessionKey, entry.kind + ':' + crypto.randomUUID(), entry.recipientKey, entry.kind, now);
    },
    reauthorize: publishAllQueued,
    close(): Promise<void> {
      return (closing ??= (async () => {
        closed = true;
        for (const deliveryId of waiters.keys()) wakeWaiters(deliveryId);
        Deferred.doneUnsafe(pass, Effect.void);
        releaseEnvelope();
        releaseAck();
        releaseReady();
        unregister?.();
        try {
          await Effect.runPromise(Scope.close(lifetime, Exit.void));
          await Promise.allSettled([...pending, appended]);
        } finally {
          await database.close?.();
        }
      })());
    },
  });
}

type FreshDeliveryOptions = Omit<SessionDeliveryServiceOptions, 'storage'> & {
  readonly openStorage: () => Promise<DeliveryStorage>;
};

/** Stay reachable without allocating a database or either worker for idle sessions. */
function freshDelivery(options: FreshDeliveryOptions): PoSessionDeliveryService {
  const { communication, openStorage } = options;
  validateRecipient(options.recipientKey);
  let opening: Promise<PoSessionDeliveryService> | undefined;
  let closing: Promise<void> | undefined;
  const acquire = async () => {
    if (closing) throw new Error('Session delivery service is closed.');
    return (opening ??= openStorage()
      .then((database) =>
        startService({ ...options, storage: database }, () => {
          if (closing) throw new Error('Session delivery service is closed.');
          releaseBootstrap();
        }),
      )
      .catch((error: unknown) => {
        opening = undefined;
        throw error instanceof Error ? error : new Error('Delivery startup failed.', { cause: error });
      }));
  };
  const receive: NonNullable<PoSessionDeliveryService['receive']> = async (sender, kind, payload) => {
    if (closing) return undefined;
    if (kind === DELIVERY_EVENT && !opening) {
      const envelope = envelopeOf(payload);
      if (
        !envelope ||
        envelope.kind === SESSION_DIGEST_KIND ||
        !(await options.authorizePeer(sender, envelope.metadata)) ||
        closing
      )
        return undefined;
      await acquire();
    }
    return (await opening)?.receive?.(sender, kind, payload);
  };
  const releaseEnvelope = communication.subscribe(DELIVERY_EVENT, (sender, payload) => {
    void receive(sender, DELIVERY_EVENT, payload).catch(options.onError);
  });
  // Announce readiness even when no outbox exists to scan.
  const releaseReady = communication.onPeerReady(() => {});
  let listening = true;
  function releaseBootstrap() {
    if (!listening) return;
    listening = false;
    releaseEnvelope();
    releaseReady();
  }
  return Object.freeze<PoSessionDeliveryService>({
    recipientKey: options.recipientKey,
    receive,
    deliver: async (request) => (await acquire()).deliver(request),
    record: async (entry) => (await acquire()).record(entry),
    stageDigest: async (request) => (await acquire()).stageDigest(request),
    waitForAdmission: async (id, timeout) => (await acquire()).waitForAdmission(id, timeout),
    openAskCandidatePage: async (query) => (await acquire()).openAskCandidatePage!(query),
    managedMessages: async (members, query) => (await opening)?.managedMessages?.(members, query) ?? [],
    inbox: async (query) => (await opening)?.inbox(query) ?? [],
    sent: async (query) => (await opening)?.sent(query) ?? [],
    outbox: async (id) => (await opening)?.outbox(id),
    outboxEnvelope: async (id) => (await opening)?.outboxEnvelope?.(id),
    consume: async (id) => (await opening)?.consume(id) ?? false,
    readmit: async () => (await opening)?.readmit(),
    reauthorize: async () => (await opening)?.reauthorize?.(),
    close: () =>
      (closing ??= (async () => {
        releaseBootstrap();
        const service = await opening?.catch(() => undefined);
        await service?.close();
      })()),
  });
}

/**
 * Binds a provider-owned endpoint at the calling plugin's scope.
 *
 * Returns the instance so the provider uses it directly rather than resolving its own binding back.
 */
export async function provideSessionDeliveryService(
  scope: Pick<PoServerScopeService, 'own' | 'provide'>,
  options: SessionDeliveryServiceOptions | FreshDeliveryOptions,
): Promise<{ readonly service: PoSessionDeliveryService; readonly close: () => Promise<void> }> {
  const service = 'openStorage' in options ? freshDelivery(options) : await createSessionDeliveryService(options);
  // A caller that throws before returning its disposer would otherwise leave the
  // database, its WAL files and its retry timer open for the life of the process.
  // close() is idempotent, so this net never conflicts with the ordered close below.
  scope.own(() => service.close());
  let unprovide: () => void | Promise<void>;
  try {
    unprovide = await scope.provide(PO_SESSION_DELIVERY_CONTRACT, service);
  } catch (error) {
    await service.close();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  return {
    service,
    close: async () => {
      await unprovide();
      await service.close();
    },
  };
}

export type {
  PoSessionDeliveryInboxState,
  PoSessionDeliveryMetadata,
  PoSessionDeliveryMode,
  PoSessionDeliveryRequest,
  PoSessionDeliveryService,
  PoSessionDigestRequest,
  PoSessionInboxEntry,
  PoSessionInboxQuery,
  PoSessionOpenAskCandidatePage,
  PoSessionOutboxEntry,
  PoSessionOutboxEnvelope,
  PoSessionSentEntry,
  SessionDeliveryServiceOptions,
} from './type';
export { PO_SESSION_DELIVERY_CONTRACT, PO_SESSION_DELIVERY_SERVICE, SESSION_DIGEST_KIND } from './type';
