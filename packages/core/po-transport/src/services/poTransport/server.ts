import {
  contractFingerprint,
  PoProtocolError,
  UPDATE_REQUIRED,
  type PoContract,
  type PoFactory,
  type PoLive,
  type PoProtocolServer,
  type PoProtocolServerOptions,
  type PoServeOptions,
  type ProtocolLink,
} from '@agimon-ai/po-contract';
import { diffRevisions, type JsonValue } from '@agimon-ai/po-contract/delta';
import { Cause, Clock, Context, Effect, Exit, Fiber, Record, References, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Check, Errors } from 'typebox/value';

import { LinkOverflowError, ProtocolDispatchFailure, WireDecodeError } from '../../dataTypes/transportErrors';
import {
  CHORD_WIRE_VERSION,
  clientRequestsResume,
  decodeFrame,
  encodeFrame,
  INBOUND_LIMIT,
  MAX_FRAME_BYTES,
  parseResumeHint,
  RESUME_MAX_BYTES,
  RESUME_MAX_DISCONNECTED,
  RESUME_MAX_SNAPSHOTS_PER_HOLD,
  RESUME_TTL_MS,
  SNAPSHOT_OPS,
  WINDOW,
  WIRE_VERSION,
  type Frame,
  type ResumeHint,
  encodeJsonString,
} from './wire';

type State = Record<string, JsonValue>;

const DEFAULT_LOG_CONTEXT: Context.Context<never> = Context.make(References.MinimumLogLevel, 'Info');

interface Served {
  readonly contract: PoContract;
  readonly factory: PoFactory<PoContract, Record<string, unknown>>;
  readonly fingerprint: string;
  readonly options: PoServeOptions | undefined;
}

interface ResumeSnapshot {
  readonly rev: number;
  readonly state: State;
}

interface ResumeHoldEntry {
  readonly key: string;
  readonly contract: string;
  readonly fingerprint: string;
  readonly paramsKey: string;
  readonly hold: number;
  readonly snapshots: readonly ResumeSnapshot[];
  readonly bytes: number;
}

interface ResumeBucket {
  readonly identity: string;
  readonly expiresAt: number;
  readonly entries: Map<string, ResumeHoldEntry>;
  bytes: number;
}

interface Holder {
  readonly connection: Connection;
  readonly hold: number;
  lastSent: State | undefined;
  sentRev: number;
  history: ResumeSnapshot[];
  resumeBaseline: ResumeSnapshot | undefined;
  unacked: number;
  dirty: boolean;
  queued?: boolean;
}

interface ServedObject {
  readonly key: string;
  readonly paramsKey: string;
  readonly served: Served;
  readonly principal: Record<string, unknown>;
  readonly principalKey: string;
  readonly implementation: Record<string, unknown>;
  readonly abort: AbortController;
  readonly holders: Set<Holder>;
  readonly cleanups: (() => void | Promise<void>)[];
  readonly live: Promise<void>;
  state: State;
  status: 'loading' | 'live' | 'ended';
  linger: Fiber.Fiber<void, never> | undefined;
}

type Direction = 'inbound' | 'outbound';

interface Connection {
  readonly link: ProtocolLink & {
    authorizeConnection?(direction: Direction): boolean | Promise<boolean>;
    readonly resumeIdentity?: string;
  };
  readonly pending: { direction: Direction; run: () => void }[];
  readonly principal: Record<string, unknown>;
  readonly principalKey: string;
  readonly resumeIdentity: string | undefined;
  resumeConnectionId: string | undefined;
  resumeEnabled: boolean;
  readonly holders: Map<number, { readonly object: ServedObject; readonly holder: Holder }>;
  readonly calls: Map<number, AbortController>;
  version: number | undefined;
  closed: boolean;
  /** When the last valid frame arrived. */
  lastInboundAt: number;
  heartbeat: ReturnType<typeof setTimeout> | undefined;
}

/** The text a holder sees for a failure that is not a Po protocol error; its cause stays with the server. */
const FAILED_MESSAGE = 'The Po server could not complete the request.';
const MAX_HOLDS_PER_CONNECTION = 512;
const clock = Clock.Clock.defaultValue();
const nowMillis = (): number => clock.currentTimeMillisUnsafe();
const interruptFiber = (fiber: Fiber.Fiber<void, never>): void => {
  Effect.runFork(fiber.pipe(Fiber.interrupt));
};
const principalKeyOf = (principal: Record<string, unknown>): string => encodeJsonString(principal);

const dispatchFailure = (cause: Cause.Cause<ProtocolDispatchFailure>): unknown => {
  // Only a single expected failure can cross the wire. Squashing can select a typed error from a mixed cause.
  const [reason] = cause.reasons;
  if (cause.reasons.length === 1 && reason !== undefined && Cause.isFailReason(reason)) {
    if (Schema.is(ProtocolDispatchFailure)(reason.error)) return reason.error.cause;
  }
  return cause;
};

/**
 * Po's server for its contracts over the v2 wire. Objects are shared per contract, params and principal; each holder
 * follows the state with deltas, folding changes while {@link WINDOW} frames wait for an ack.
 */
export function createPoProtocolServer<P extends Record<string, unknown>>(
  options: PoProtocolServerOptions,
): PoProtocolServer<P> {
  const served = new Map<string, Served>();
  const objects = new Map<string, ServedObject>();
  const connections = new Set<Connection>();
  const pendingCleanups = new Set<Promise<void>>();
  const resumeEncoder = new TextEncoder();
  const rawResume = options.resume;
  const resumeConfig =
    rawResume === undefined || rawResume === false
      ? undefined
      : (() => {
          const ttlMs = rawResume === true ? RESUME_TTL_MS : (rawResume.ttlMs ?? RESUME_TTL_MS);
          const maxDisconnected =
            rawResume === true ? RESUME_MAX_DISCONNECTED : (rawResume.maxDisconnected ?? RESUME_MAX_DISCONNECTED);
          const maxBytes = rawResume === true ? RESUME_MAX_BYTES : (rawResume.maxBytes ?? RESUME_MAX_BYTES);
          const maxSnapshotsPerHold =
            rawResume === true
              ? RESUME_MAX_SNAPSHOTS_PER_HOLD
              : (rawResume.maxSnapshotsPerHold ?? RESUME_MAX_SNAPSHOTS_PER_HOLD);
          if (ttlMs <= 0 || maxDisconnected <= 0 || maxBytes <= 0 || maxSnapshotsPerHold <= 0) return undefined;
          return { ttlMs, maxDisconnected, maxBytes, maxSnapshotsPerHold };
        })();
  const serverRunToken = resumeConfig ? SecureRandom.uuidV4Unsafe() : undefined;
  const resumeBuckets = new Set<ResumeBucket>();
  const resumeIndex = new Map<string, { bucket: ResumeBucket; entry: ResumeHoldEntry }>();
  let resumeTotalBytes = 0;
  let resumeSweepTimer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let closed = false;

  const resumeEntryKey = (
    identity: string,
    connId: string,
    contract: string,
    fingerprint: string,
    paramsKey: string,
    hold: number,
  ): string => `${identity}\u0000${connId}\u0000${contract}\u0000${fingerprint}\u0000${paramsKey}\u0000${hold}`;

  const clearResumeSweep = (): void => {
    if (resumeSweepTimer !== undefined) {
      clearTimeout(resumeSweepTimer);
      resumeSweepTimer = undefined;
    }
  };

  const removeResumeBucket = (bucket: ResumeBucket): void => {
    if (!resumeBuckets.delete(bucket)) return;
    for (const key of bucket.entries.keys()) resumeIndex.delete(key);
    resumeTotalBytes = Math.max(0, resumeTotalBytes - bucket.bytes);
    if (resumeBuckets.size === 0) clearResumeSweep();
  };

  const removeResumeEntry = (key: string): ResumeHoldEntry | undefined => {
    const hit = resumeIndex.get(key);
    if (hit === undefined) return undefined;
    resumeIndex.delete(key);
    hit.bucket.entries.delete(key);
    hit.bucket.bytes = Math.max(0, hit.bucket.bytes - hit.entry.bytes);
    resumeTotalBytes = Math.max(0, resumeTotalBytes - hit.entry.bytes);
    if (hit.bucket.entries.size === 0) resumeBuckets.delete(hit.bucket);
    if (resumeBuckets.size === 0) clearResumeSweep();
    return hit.entry;
  };

  const scheduleResumeSweep = (now = nowMillis()): void => {
    clearResumeSweep();
    if (resumeBuckets.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const bucket of resumeBuckets) if (bucket.expiresAt < earliest) earliest = bucket.expiresAt;
    if (!Number.isFinite(earliest)) return;
    resumeSweepTimer = setTimeout(
      () => {
        resumeSweepTimer = undefined;
        pruneExpiredResume(nowMillis());
      },
      Math.max(0, earliest - now),
    );
    (resumeSweepTimer as { unref?: () => void }).unref?.();
  };

  const pruneExpiredResume = (now = nowMillis()): void => {
    for (const bucket of Array.from(resumeBuckets)) {
      if (bucket.expiresAt <= now) removeResumeBucket(bucket);
    }
    scheduleResumeSweep(now);
  };

  const purgeResume = (identity?: string): void => {
    if (identity === undefined) {
      resumeBuckets.clear();
      resumeIndex.clear();
      resumeTotalBytes = 0;
      clearResumeSweep();
      return;
    }
    for (const bucket of Array.from(resumeBuckets)) {
      if (bucket.identity === identity) removeResumeBucket(bucket);
    }
    scheduleResumeSweep();
  };

  const purgeResumeForObject = (contract: string, fingerprint: string, paramsKey: string): void => {
    for (const [key, { entry }] of Array.from(resumeIndex.entries())) {
      if (entry.contract === contract && entry.fingerprint === fingerprint && entry.paramsKey === paramsKey) {
        removeResumeEntry(key);
      }
    }
  };

  const storeDisconnectedResume = (connection: Connection): void => {
    if (
      resumeConfig === undefined ||
      !connection.resumeEnabled ||
      connection.resumeIdentity === undefined ||
      connection.resumeConnectionId === undefined
    )
      return;
    const now = nowMillis();
    pruneExpiredResume(now);
    const entries = new Map<string, ResumeHoldEntry>();
    let bucketBytes = 0;
    for (const { object, holder } of connection.holders.values()) {
      if (object.served.options?.resume !== true || object.status === 'ended' || holder.history.length === 0) continue;
      const snapshots = holder.history.slice(-resumeConfig.maxSnapshotsPerHold);
      let entryBytes = 0;
      for (const snapshot of snapshots) entryBytes += resumeEncoder.encode(encodeJsonString(snapshot.state)).byteLength;
      if (entryBytes > resumeConfig.maxBytes) continue;
      const key = resumeEntryKey(
        connection.resumeIdentity,
        connection.resumeConnectionId,
        object.served.contract.name,
        object.served.fingerprint,
        object.paramsKey,
        holder.hold,
      );
      entries.set(key, {
        key,
        contract: object.served.contract.name,
        fingerprint: object.served.fingerprint,
        paramsKey: object.paramsKey,
        hold: holder.hold,
        snapshots,
        bytes: entryBytes,
      });
      bucketBytes += entryBytes;
    }
    if (entries.size === 0 || bucketBytes > resumeConfig.maxBytes) return;
    for (const key of entries.keys()) removeResumeEntry(key);
    for (const oldest of Array.from(resumeBuckets)) {
      if (resumeBuckets.size < resumeConfig.maxDisconnected && resumeTotalBytes + bucketBytes <= resumeConfig.maxBytes)
        break;
      removeResumeBucket(oldest);
    }
    if (resumeBuckets.size >= resumeConfig.maxDisconnected || resumeTotalBytes + bucketBytes > resumeConfig.maxBytes)
      return;
    const bucket: ResumeBucket = {
      identity: connection.resumeIdentity,
      expiresAt: now + resumeConfig.ttlMs,
      entries,
      bytes: bucketBytes,
    };
    resumeBuckets.add(bucket);
    resumeTotalBytes += bucketBytes;
    for (const [key, entry] of entries) resumeIndex.set(key, { bucket, entry });
    scheduleResumeSweep(now);
  };

  const consumeResumeBaseline = (
    connection: Connection,
    contract: string,
    fingerprint: string,
    paramsKey: string,
    hint: ResumeHint,
  ): ResumeSnapshot | undefined => {
    if (
      resumeConfig === undefined ||
      serverRunToken === undefined ||
      !connection.resumeEnabled ||
      connection.resumeIdentity === undefined
    )
      return undefined;
    pruneExpiredResume();
    if (hint.token !== serverRunToken) return undefined;
    if (hint.conn !== undefined) {
      const key = resumeEntryKey(connection.resumeIdentity, hint.conn, contract, fingerprint, paramsKey, hint.hold);
      const entry = removeResumeEntry(key);
      if (entry === undefined) return undefined;
      return entry.snapshots.find((snapshot) => snapshot.rev === hint.rev);
    }
    // Compatibility fallback for clients that omit `conn`: only match when unambiguous.
    let match: ResumeHoldEntry | undefined;
    for (const { bucket, entry } of resumeIndex.values()) {
      if (
        bucket.identity !== connection.resumeIdentity ||
        entry.contract !== contract ||
        entry.fingerprint !== fingerprint ||
        entry.paramsKey !== paramsKey ||
        entry.hold !== hint.hold
      )
        continue;
      if (match !== undefined) return undefined;
      match = entry;
    }
    if (match === undefined) return undefined;
    const entry = removeResumeEntry(match.key);
    if (entry === undefined) return undefined;
    return entry.snapshots.find((snapshot) => snapshot.rev === hint.rev);
  };
  // Invoke cleanups immediately in the caller's order, then track their foreign promises without canceling them.
  const trackCleanup = (fn: () => void | Promise<void>): void => {
    try {
      const done = Promise.resolve(fn()).catch(report);
      pendingCleanups.add(done);
      void done.finally(() => pendingCleanups.delete(done));
    } catch (failure) {
      report(failure);
    }
  };

  const report = (error: unknown, request?: string): void => {
    if (options.onError) options.onError(error, request);
    else Effect.runSyncWith(DEFAULT_LOG_CONTEXT)(Effect.logError(`Po protocol server ${options.name} failed:`, error));
  };

  /** A Po protocol error's `code`, `message` and `reason`; any other failure is reported privately and sent as `failed`. */
  const errorFields = (error: unknown, request?: string): [string, string, ...string[]] => {
    if (error instanceof PoProtocolError)
      return error.reason === undefined ? [error.code, error.message] : [error.code, error.message, error.reason];
    report(error, request);
    return ['failed', FAILED_MESSAGE];
  };

  // One bounded FIFO per link across both directions. A live lease stays synchronous, and
  // a pending renewal blocks only this link. Check each queued operation against the new lease.
  const deny = (connection: Connection): void => {
    if (connection.closed) return;
    dropConnection(connection, false);
    connection.link.close(4401, 'access_revoked');
  };
  const drain = (connection: Connection, approved = false): void => {
    const queue = connection.pending;
    while (queue.length && !connection.closed) {
      const next = queue[0]!;
      if (!approved) {
        let decision;
        try {
          decision = connection.link.authorizeConnection?.(next.direction);
        } catch {
          return deny(connection);
        }
        if (typeof decision === 'object' && decision !== null) {
          void decision.then(
            (ok) => (ok === true ? drain(connection, true) : deny(connection)),
            () => deny(connection),
          );
          return;
        }
        if (decision !== true) return deny(connection);
      }
      if (connection.closed) return;
      approved = false;
      try {
        next.run();
      } catch (error) {
        report(error);
        return deny(connection);
      }
      queue.shift();
    }
  };
  const gate = (connection: Connection, direction: Direction, run: () => void): void => {
    if (connection.closed) return;
    if (!connection.link.authorizeConnection) return run();
    if (connection.pending.length >= INBOUND_LIMIT) return deny(connection);
    if (connection.pending.push({ direction, run }) === 1) drain(connection);
  };

  const write = (
    connection: Connection,
    frame: Frame,
    contract?: string,
    method?: string,
    message = encodeFrame(frame),
  ): void => {
    if (connection.closed) return;
    if (contract === undefined) return connection.link.send(message);
    const [tag, , body] = frame;
    connection.link.send(message, {
      frame: tag,
      contract,
      ...(method === undefined ? {} : { method }),
      rootReplacement: tag === 'v' || (tag === 's' && Array.isArray(body) && body[0]?.[0] === 'r'),
    });
  };

  const send = (connection: Connection, frame: Frame, contract?: string, method?: string): void =>
    gate(connection, 'outbound', () => write(connection, frame, contract, method));

  const pushState = (object: ServedObject, holder: Holder): void => {
    if (object.status !== 'live' || holder.queued) return;
    holder.queued = true;
    gate(holder.connection, 'outbound', () => {
      holder.queued = false;
      if (!object.holders.has(holder)) return;
      if (holder.unacked >= WINDOW) {
        holder.dirty = true;
        return;
      }
      holder.dirty = false;
      const { name } = object.served.contract;
      const baseline = holder.resumeBaseline;
      holder.resumeBaseline = undefined;
      let frame: Frame = ['b', holder.hold, object.state];
      let nextRev = 1;
      if (baseline !== undefined) {
        const ops = diffRevisions(baseline.state, object.state);
        if (ops.length <= SNAPSHOT_OPS) {
          frame = ['s', holder.hold, ops];
          nextRev = baseline.rev + 1;
        }
      } else if (holder.lastSent !== undefined) {
        const ops = diffRevisions(holder.lastSent, object.state);
        if (ops.length === 0) return;
        frame = ops.length > SNAPSHOT_OPS ? ['v', holder.hold, object.state] : ['s', holder.hold, ops];
        nextRev = holder.sentRev + 1;
      }
      let message = encodeFrame(frame);
      if (baseline !== undefined && frame[0] === 's' && message.byteLength > MAX_FRAME_BYTES) {
        frame = ['b', holder.hold, object.state];
        nextRev = 1;
        message = encodeFrame(frame);
      }
      if (message.byteLength > MAX_FRAME_BYTES) {
        // Sending it would close the link and every other hold on it, so only this hold ends.
        const error = new PoProtocolError({
          code: 'overloaded',
          message: `${name} state needs ${message.byteLength} bytes; one frame carries at most ${MAX_FRAME_BYTES}.`,
        });
        report(error, name);
        holder.connection.holders.delete(holder.hold);
        release(object, holder);
        write(holder.connection, ['f', holder.hold, ...errorFields(error)]);
        return;
      }
      write(holder.connection, frame, name, undefined, message);
      holder.lastSent = object.state;
      holder.sentRev = nextRev;
      if (resumeConfig !== undefined && holder.connection.resumeEnabled && object.served.options?.resume === true) {
        holder.history.push({ rev: nextRev, state: object.state });
        if (holder.history.length > resumeConfig.maxSnapshotsPerHold) {
          holder.history.splice(0, holder.history.length - resumeConfig.maxSnapshotsPerHold);
        }
      }
      holder.unacked += 1;
    });
  };

  const endObject = (object: ServedObject, error: PoProtocolError | undefined, purge = true): void => {
    if (object.status === 'ended') return;
    object.status = 'ended';
    if (object.linger !== undefined) {
      interruptFiber(object.linger);
      object.linger = undefined;
    }
    objects.delete(object.key);
    if (purge && error !== undefined) {
      purgeResumeForObject(object.served.contract.name, object.served.fingerprint, object.paramsKey);
      if (error.code === 'forbidden') {
        for (const holder of object.holders) purgeResume(holder.connection.resumeIdentity);
      }
    }
    object.abort.abort(
      error ?? new PoProtocolError({ code: 'gone', message: `${object.served.contract.name} ended.` }),
    );
    const fields = errorFields(
      error ?? new PoProtocolError({ code: 'gone', message: `${object.served.contract.name} ended.` }),
    );
    for (const holder of object.holders) {
      holder.connection.holders.delete(holder.hold);
      send(holder.connection, ['f', holder.hold, ...fields]);
    }
    object.holders.clear();
    for (const cleanup of object.cleanups.splice(0).reverse()) {
      trackCleanup(cleanup);
    }
  };

  const release = (object: ServedObject, holder: Holder): void => {
    object.holders.delete(holder);
    if (object.holders.size > 0 || object.status === 'ended') return;
    const linger = object.served.options?.linger;
    if (linger === undefined || linger <= 0) endObject(object, undefined);
    else
      object.linger = Effect.runFork(
        Effect.sleep(linger).pipe(Effect.andThen(Effect.sync(() => endObject(object, undefined)))),
      );
  };

  const createObject = (entry: Served, params: Record<string, unknown>, connection: Connection): ServedObject => {
    const paramsKey = encodeJsonString(params);
    const key = `${entry.contract.name}\u0000${connection.principalKey}\u0000${paramsKey}`;
    const opens: (() => Promise<void>)[] = [];
    const attaches: (() => () => void)[] = [];
    const cleanups: (() => void | Promise<void>)[] = [];
    let factoryDone = false;
    const implementation = entry.factory(params as never, connection.principal, {
      subscribe(attach) {
        if (factoryDone) throw new Error(`${entry.contract.name}: subscribe is valid only while the factory runs.`);
        attaches.push(attach);
      },
      open<T>(open: () => Promise<T>, close: (value: T) => void | Promise<void>) {
        if (factoryDone) throw new Error(`${entry.contract.name}: open is valid only while the factory runs.`);
        const slot: { opened: boolean; value: T | undefined } = { opened: false, value: undefined };
        opens.push(async () => {
          if (object.abort.signal.aborted) return;
          const value = await open();
          if (object.abort.signal.aborted) {
            // Late completion after cleanup drained: close exactly once rather than leaking.
            trackCleanup(() => close(value));
            return;
          }
          slot.value = value;
          slot.opened = true;
          cleanups.push(() => close(value));
        });
        return {
          get value(): T {
            if (!slot.opened)
              throw new PoProtocolError({ code: 'not_ready', message: `${entry.contract.name}: not live yet` });
            return slot.value as T;
          },
        };
      },
    }) as unknown as Record<string, unknown>;
    factoryDone = true;
    const stateKeys = Record.keys(entry.contract.spec.state);
    const state: State = {};
    for (const name of stateKeys) state[name] = (implementation[name] as PoLive<JsonValue>).value;
    // Definite: the `live` body below reads `object` only after its first await, once this assignment ran.
    let object!: ServedObject;
    object = {
      key,
      paramsKey,
      served: entry,
      principal: connection.principal,
      principalKey: connection.principalKey,
      implementation,
      abort: new AbortController(),
      holders: new Set(),
      cleanups,
      state,
      status: 'loading',
      linger: undefined,
      live: (async () => {
        // Yield first: `object` is assigned once this function returns its promise.
        await Promise.resolve();
        // Open sequentially in registration order. Do not interrupt a foreign open: its late value still needs closing.
        for (const open of opens) await open();
        if (object.status === 'ended') return;
        for (const attach of attaches) cleanups.push(attach());
        for (const name of stateKeys)
          cleanups.push(
            (implementation[name] as PoLive<JsonValue>).subscribe((value) => {
              if (object.status === 'ended' || object.state[name] === value) return;
              object.state = { ...object.state, [name]: value };
              for (const holder of object.holders) pushState(object, holder);
            }),
          );
        object.status = 'live';
        for (const holder of object.holders) pushState(object, holder);
      })(),
    };
    object.live.catch((failure: unknown) => {
      endObject(
        object,
        failure instanceof PoProtocolError
          ? failure
          : new PoProtocolError({ code: 'failed', message: errorFields(failure, entry.contract.name)[1] }),
      );
    });
    objects.set(key, object);
    return object;
  };

  const onHold = (connection: Connection, frame: Frame): void => {
    const [, hold, name, fingerprint, params] = frame as [string, number, string, string, Record<string, unknown>];
    if (typeof hold !== 'number' || connection.holders.has(hold)) return;
    if (connection.holders.size >= MAX_HOLDS_PER_CONNECTION) {
      send(connection, ['f', hold, 'overloaded', 'Too many active holds on one Po link.']);
      return;
    }
    const entry = served.get(name);
    if (entry === undefined) {
      send(connection, ['f', hold, 'not_found', `${name} is not served.`]);
      return;
    }
    if (connection.version !== WIRE_VERSION || fingerprint !== entry.fingerprint) {
      send(connection, ['f', hold, UPDATE_REQUIRED, `The Po server runs other protocol code for ${name}.`]);
      return;
    }
    const values = typeof params === 'object' && params !== null ? params : {};
    for (const [field, schema] of Record.toEntries(entry.contract.spec.params)) {
      if (!Check(schema, values[field])) {
        send(connection, ['f', hold, 'invalid', `${name}: invalid params (${field})`]);
        return;
      }
    }
    const paramsKey = encodeJsonString(values);
    const resumeHint = parseResumeHint(frame[5]);
    const resumeBaseline =
      entry.options?.resume === true && resumeHint !== undefined
        ? consumeResumeBaseline(connection, name, entry.fingerprint, paramsKey, resumeHint)
        : undefined;
    const key = `${name}\u0000${connection.principalKey}\u0000${paramsKey}`;
    let object = objects.get(key);
    if (resumeBaseline !== undefined && object !== undefined && object.holders.size === 0) {
      endObject(object, undefined, false);
      object = undefined;
    }
    if (object === undefined) {
      const exit = Effect.runSyncExit(
        Effect.try({
          try: () => createObject(entry, values, connection),
          catch: (cause) => ProtocolDispatchFailure.make({ cause }),
        }),
      );
      if (Exit.isFailure(exit)) {
        send(connection, ['f', hold, ...errorFields(dispatchFailure(exit.cause), name)]);
        return;
      }
      object = exit.value;
    }
    if (object.linger !== undefined) {
      interruptFiber(object.linger);
      object.linger = undefined;
    }
    const holder: Holder = {
      connection,
      hold,
      lastSent: undefined,
      sentRev: 0,
      history: [],
      resumeBaseline,
      unacked: 0,
      dirty: false,
    };
    object.holders.add(holder);
    connection.holders.set(hold, { object, holder });
    pushState(object, holder);
  };

  const onCall = (connection: Connection, frame: Frame): void => {
    const [, call, hold, method, args] = frame as [string, number, number, string, unknown];
    if (typeof call !== 'number' || connection.calls.has(call)) return;
    if (connection.calls.size >= INBOUND_LIMIT) {
      report(LinkOverflowError.make({ message: `More than ${INBOUND_LIMIT} calls on one Po link.` }));
      connection.link.close();
      return;
    }
    const held = connection.holders.get(hold);
    const methods = held?.object.served.contract.spec.methods;
    const schemas = methods && typeof method === 'string' && Record.has(methods, method) ? methods[method] : undefined;
    if (held === undefined || schemas === undefined) {
      send(connection, ['e', call, 'not_found', `No ${method} on hold ${hold}.`]);
      return;
    }
    const { object } = held;
    const contractName = object.served.contract.name;
    if (schemas.args !== undefined && !Check(schemas.args, args)) {
      const first = Errors(schemas.args, args)[0];
      const where = first === undefined ? '' : ` (${first.instancePath || '/'} ${first.message})`;
      send(connection, ['e', call, 'invalid', `${contractName}.${method}: invalid arguments${where}`]);
      return;
    }
    const controller = new AbortController();
    const onEnd = (): void => controller.abort(object.abort.signal.reason);
    object.abort.signal.addEventListener('abort', onEnd, { once: true });
    connection.calls.set(call, controller);
    void (async () => {
      try {
        // Keep readiness, handler settlement and reply in one continuation. The controller is cooperative: racing
        // the Effect against it would retire the call ID while the foreign handler could still send a reply.
        const dispatchInsideGate = (invoke: () => Promise<unknown>): Effect.Effect<unknown, ProtocolDispatchFailure> =>
          Effect.callback<unknown, ProtocolDispatchFailure>((resume) => {
            const abort = (): void => {
              resume(Effect.fail(ProtocolDispatchFailure.make({ cause: controller.signal.reason })));
            };
            controller.signal.addEventListener('abort', abort, { once: true });
            gate(connection, 'inbound', () => {
              controller.signal.removeEventListener('abort', abort);
              if (controller.signal.aborted) return;
              try {
                // Call the handler synchronously inside the gate callback before resuming Effect.
                const pending = invoke();
                resume(
                  Effect.tryPromise({
                    try: () => Promise.resolve(pending),
                    catch: (cause) => ProtocolDispatchFailure.make({ cause }),
                  }),
                );
              } catch (cause) {
                resume(Effect.fail(ProtocolDispatchFailure.make({ cause })));
              }
            });
            return Effect.sync(() => {
              controller.signal.removeEventListener('abort', abort);
            });
          });
        const exit = await Effect.runPromiseExit(
          Effect.gen(function* () {
            yield* Effect.tryPromise({
              try: () => object.live,
              catch: (cause) => ProtocolDispatchFailure.make({ cause }),
            });
            if (controller.signal.aborted) {
              if (!connection.closed) {
                yield* Effect.try({
                  try: () =>
                    send(connection, [
                      'e',
                      call,
                      ...errorFields(
                        controller.signal.reason ?? new PoProtocolError({ code: 'aborted', message: 'Call aborted.' }),
                      ),
                    ]),
                  catch: (cause) => ProtocolDispatchFailure.make({ cause }),
                });
              }
              return;
            }
            if (object.status === 'ended' || connection.closed) return;
            const handler = object.implementation[method] as (...input: unknown[]) => Promise<unknown>;
            const context = { principal: object.principal, signal: controller.signal };
            const invoke = () => (schemas.args === undefined ? handler(context) : handler(args, context));
            // Readiness may outlive the original inbound lease. Dispatch (including channel receive)
            // inside the gate again, with no await between approval and the handler.
            const result = connection.link.authorizeConnection
              ? yield* dispatchInsideGate(invoke)
              : yield* Effect.tryPromise({
                  try: invoke,
                  catch: (cause) => ProtocolDispatchFailure.make({ cause }),
                });
            yield* Effect.try({
              try: () => send(connection, ['r', call, result === undefined ? null : result], contractName, method),
              catch: (cause) => ProtocolDispatchFailure.make({ cause }),
            });
          }),
        );
        if (Exit.isFailure(exit)) {
          const failure = dispatchFailure(exit.cause);
          const request = `${contractName}.${method}`;
          if (!connection.closed) send(connection, ['e', call, ...errorFields(failure, request)]);
          else if (!(failure instanceof PoProtocolError)) report(failure, request);
        }
      } finally {
        object.abort.signal.removeEventListener('abort', onEnd);
        connection.calls.delete(call);
      }
    })();
  };

  const onMessage = (connection: Connection, message: Uint8Array): void => {
    const frame = decodeFrame(message);
    if (Schema.is(WireDecodeError)(frame)) {
      report(frame);
      connection.link.close();
      return;
    }
    connection.lastInboundAt = nowMillis();
    const [tag] = frame;
    if (connection.version === undefined) {
      if (tag !== 'h' || typeof frame[1] !== 'number') {
        report(WireDecodeError.make({ message: 'A Po client must open with a hello.' }));
        connection.link.close();
        return;
      }
      connection.version = frame[1];
      // A Chord 1.8 client hears a Chord greeting, so its holds can be refused as contract mismatches.
      if (frame[1] === CHORD_WIRE_VERSION)
        send(connection, ['h', CHORD_WIRE_VERSION, SecureRandom.uuidV4Unsafe(), 10_000]);
      else if (
        resumeConfig !== undefined &&
        serverRunToken !== undefined &&
        connection.resumeIdentity !== undefined &&
        clientRequestsResume(frame[2])
      ) {
        connection.resumeEnabled = true;
        connection.resumeConnectionId = SecureRandom.uuidV4Unsafe();
        send(connection, ['h', WIRE_VERSION, { resume: serverRunToken, conn: connection.resumeConnectionId }]);
      } else send(connection, ['h', WIRE_VERSION]);
      return;
    }
    if (connection.version === CHORD_WIRE_VERSION) {
      if (tag === 'H' && typeof frame[1] === 'number')
        send(connection, [
          'f',
          frame[1],
          'b',
          { kind: 'chord', error: { code: 'contract_mismatch', message: 'The Po server requires a newer client.' } },
        ]);
      else if (tag === 'p') send(connection, ['P']);
      return;
    }
    switch (tag) {
      case 'H':
        onHold(connection, frame);
        return;
      case 'R': {
        const held = connection.holders.get(frame[1] as number);
        if (held === undefined) return;
        connection.holders.delete(frame[1] as number);
        held.holder.history.length = 0;
        if (connection.resumeIdentity !== undefined && connection.resumeConnectionId !== undefined) {
          removeResumeEntry(
            resumeEntryKey(
              connection.resumeIdentity,
              connection.resumeConnectionId,
              held.object.served.contract.name,
              held.object.served.fingerprint,
              held.object.paramsKey,
              held.holder.hold,
            ),
          );
        }
        release(held.object, held.holder);
        return;
      }
      case 'c':
        onCall(connection, frame);
        return;
      case 'x':
        connection.calls
          .get(frame[1] as number)
          ?.abort(new PoProtocolError({ code: 'aborted', message: 'The caller aborted.' }));
        return;
      case 'a': {
        const held = connection.holders.get(frame[1] as number);
        if (held === undefined) return;
        held.holder.unacked = Math.max(0, held.holder.unacked - 1);
        if (held.holder.dirty) pushState(held.object, held.holder);
        return;
      }
      case 'p':
        send(connection, ['P']);
        return;
      case 'P':
        return;
      default:
        return;
    }
  };

  const dropConnection = (connection: Connection, retainResume = true): void => {
    if (connection.closed) return;
    connection.closed = true;
    connection.pending.length = 0;
    if (connection.heartbeat !== undefined) clearTimeout(connection.heartbeat);
    connections.delete(connection);
    if (retainResume) storeDisconnectedResume(connection);
    else purgeResume(connection.resumeIdentity);
    for (const controller of connection.calls.values())
      controller.abort(new PoProtocolError({ code: 'disconnected', message: 'The Po link closed.' }));
    connection.calls.clear();
    for (const { object, holder } of connection.holders.values()) {
      holder.history.length = 0;
      release(object, holder);
    }
    connection.holders.clear();
  };

  const startHeartbeat = (connection: Connection, heartbeat: { intervalMs: number; timeoutMs: number }): void => {
    const { intervalMs, timeoutMs } = heartbeat;
    // Wake for the next ping or the silence deadline, whichever comes first.
    const dueAt = Math.min(nowMillis() + intervalMs, connection.lastInboundAt + timeoutMs);
    connection.heartbeat = setTimeout(
      () => {
        const now = nowMillis();
        // A timer this late means the host slept or stalled, so the silence says nothing about the peer.
        if (now - dueAt > intervalMs) connection.lastInboundAt = now;
        let lost = now - connection.lastInboundAt >= timeoutMs;
        try {
          if (!lost && connection.version !== undefined) send(connection, ['p']);
        } catch (failure) {
          report(failure);
          lost = true;
        }
        if (connection.closed) return;
        if (!lost) {
          startHeartbeat(connection, heartbeat);
          return;
        }
        dropConnection(connection);
        try {
          connection.link.close();
        } catch (failure) {
          // The goodbye fails on a broken socket too, and nothing above a timer would catch it.
          report(failure);
        }
      },
      Math.max(0, dueAt - nowMillis()),
    );
    (connection.heartbeat as { unref?: () => void }).unref?.();
  };

  return {
    serve<C extends PoContract>(contract: C, factory: PoFactory<C, P>, serveOptions?: PoServeOptions) {
      if (started) throw new Error(`${contract.name} is served after the protocol server started.`);
      served.set(contract.name, {
        contract,
        factory: factory as unknown as PoFactory<PoContract, Record<string, unknown>>,
        fingerprint: contractFingerprint(contract),
        options: serveOptions,
      });
    },
    accept(link, principal) {
      started = true;
      if (closed) {
        link.close();
        return;
      }
      const rawResumeIdentity = (link as { readonly resumeIdentity?: unknown }).resumeIdentity;
      const resumeIdentity =
        typeof rawResumeIdentity === 'string' && rawResumeIdentity.length > 0 ? rawResumeIdentity : undefined;
      const connection: Connection = {
        link,
        principal: principal as Record<string, unknown>,
        principalKey: principalKeyOf(principal as Record<string, unknown>),
        resumeIdentity,
        resumeConnectionId: undefined,
        resumeEnabled: false,
        holders: new Map(),
        calls: new Map(),
        pending: [],
        version: undefined,
        closed: false,
        lastInboundAt: nowMillis(),
        heartbeat: undefined,
      };
      connections.add(connection);
      link.onClose(() => dropConnection(connection));
      link.onMessage((message) => {
        try {
          gate(connection, 'inbound', () => onMessage(connection, message));
        } catch (failure) {
          report(failure);
        }
      });
      if (options.heartbeat !== undefined && !connection.closed) startHeartbeat(connection, options.heartbeat);
    },
    revoke(principal, code = 4403, reason = 'access_revoked') {
      const key = principalKeyOf(principal as Record<string, unknown>);
      // A revoked hosted link must never drain queued frames, including terminal frames.
      for (const connection of Array.from(connections)) {
        if (connection.principalKey !== key || !connection.link.authorizeConnection) continue;
        dropConnection(connection, false);
        connection.link.close(code, reason);
      }
      // End held objects first so each holder gets its `forbidden` frame before the link closes.
      for (const object of Array.from(objects.values()))
        if (object.principalKey === key)
          endObject(object, new PoProtocolError({ code: 'forbidden', message: 'Access was revoked.' }));
      for (const connection of Array.from(connections))
        if (connection.principalKey === key) {
          // WebSocket close is asynchronous. Ignore any queued holds and calls immediately.
          dropConnection(connection, false);
          connection.link.close(code, reason);
        }
    },
    purgeResume(resumeIdentity) {
      purgeResume(resumeIdentity);
    },
    async close() {
      closed = true;
      purgeResume();
      for (const connection of Array.from(connections)) {
        if (connection.link.authorizeConnection) dropConnection(connection, false);
        connection.link.close();
      }
      for (const object of Array.from(objects.values())) endObject(object, undefined);
      // Drain cleanups already started, not pending opens. Late acquisitions close themselves on settlement.
      await Promise.allSettled(Array.from(pendingCleanups));
    },
  };
}
