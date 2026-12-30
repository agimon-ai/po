import { diServiceProxy, makeDiServiceBinding, type DiServiceProxy } from '@agimon-ai/po-di/graph';
import { Effect, RcMap, Scope, type Duration } from 'effect';

import type { OpenSessionRecord } from '../schemas/openSessionRecord';

/**
 * Canonical placement snapshot key for a saved session.
 * Never key leases by session ID alone: the same ID can move to a different
 * workspace, checkout, coordinator, or applied profile.
 */
export function savedSessionPlacementKey(record: OpenSessionRecord): string {
  return JSON.stringify([
    record.sessionId,
    record.workspaceId,
    record.cwd,
    record.repoRoot ?? null,
    record.groupingRoot ?? null,
    record.parentSessionId ?? null,
    record.sessionProvenance ?? null,
    record.interaction ?? null,
    record.requireCodeMode ?? null,
    record.coordinator ? [record.coordinator.profile, record.coordinator.model ?? null, record.coordinator.name] : null,
    record.appliedProfile ?? null,
  ]);
}

export interface SavedSessionServices<Reader, Runtime, E> {
  (record: OpenSessionRecord): DiServiceProxy<Reader, Runtime, never, E>;
  /**
   * Invalidate cached placement binding(s) without opening any session runtime.
   * Existing in-flight leases finish against their original binding.
   */
  readonly invalidate: (record?: OpenSessionRecord) => Effect.Effect<void>;
}

/**
 * The saved record is a placement snapshot. Never join a lease by session ID alone:
 * the same ID can move to a different workspace or checkout. The hub continues to
 * own the actual runtime and its idle, recovery and generation fences.
 */
export function makeSavedSessionServices<Reader, Runtime, E>(options: {
  readonly reader: (record: OpenSessionRecord) => Reader;
  readonly open: (record: OpenSessionRecord) => Effect.Effect<Runtime, E, Scope.Scope>;
  readonly idleTimeToLive?: Duration.Input;
}): Effect.Effect<SavedSessionServices<Reader, Runtime, E>, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Only populated when a proxy effect actually runs, and released when the RcMap entry closes.
    const latestRecords = new Map<string, OpenSessionRecord>();
    const bindings = yield* RcMap.make({
      lookup: (key: string) =>
        Effect.gen(function* () {
          const snapshot = latestRecords.get(key);
          if (snapshot === undefined) {
            return yield* Effect.die(new Error(`Saved session placement snapshot missing for key: ${key}`));
          }
          yield* Scope.addFinalizer(
            yield* Scope.Scope,
            Effect.sync(() => {
              if (latestRecords.get(key) === snapshot) latestRecords.delete(key);
            }),
          );
          const binding = yield* makeDiServiceBinding({
            loader: Effect.sync(() => options.reader(snapshot)),
            acquire: () => options.open(snapshot),
            ...(options.idleTimeToLive === undefined ? {} : { idleTimeToLive: options.idleTimeToLive }),
          });
          return binding.proxy;
        }),
    });
    // Retaining a proxy retains neither a scope nor a live instance between operations.
    const proxies = new WeakMap<OpenSessionRecord, DiServiceProxy<Reader, Runtime, never, E>>();
    const resolve = ((record: OpenSessionRecord) => {
      const existing = proxies.get(record);
      if (existing) return existing;
      const key = savedSessionPlacementKey(record);
      const current = Effect.suspend(() => {
        latestRecords.set(key, record);
        return RcMap.get(bindings, key);
      });
      const proxy = diServiceProxy(current);
      proxies.set(record, proxy);
      return proxy;
    }) as SavedSessionServices<Reader, Runtime, E>;
    const invalidate = (record?: OpenSessionRecord): Effect.Effect<void> => {
      if (record !== undefined) {
        const key = savedSessionPlacementKey(record);
        return RcMap.invalidate(bindings, key);
      }
      return Effect.flatMap(RcMap.keys(bindings), (keys) =>
        Effect.forEach(Array.from(keys), (key) => RcMap.invalidate(bindings, key), { discard: true }),
      );
    };
    return Object.assign(resolve, { invalidate });
  });
}

declare const admittedRead: unique symbol;

/** A request-local projection, never a shared discovery key or a live session grant. */
export interface AdmittedSessionReadContext {
  readonly [admittedRead]: true;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly repoRoot?: string;
  readonly artifactRoot?: string;
  readonly signal: AbortSignal;
  readonly revision: string;
  readonly readDocument?: () => Promise<string | undefined>;
}

/** Host routing only, AFTER authorization. Roots and the zero-path reader come from
 * the admitted placement and host grants, never URL parameters or request data. */
export function makeAdmittedSessionReadContext(input: {
  readonly record: OpenSessionRecord;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly signal: AbortSignal;
  readonly revision: string;
  readonly artifactRoot?: string;
  readonly readDocument?: (signal: AbortSignal) => Promise<string | undefined>;
}): AdmittedSessionReadContext {
  const { record, sessionId, workspaceId, signal, revision, artifactRoot, readDocument } = input;
  signal.throwIfAborted();
  if (
    !sessionId ||
    !workspaceId ||
    !record.cwd ||
    !revision ||
    sessionId !== record.sessionId ||
    workspaceId !== record.workspaceId
  ) {
    throw new Error('Invalid admitted session placement');
  }
  return Object.freeze({
    sessionId,
    workspaceId,
    cwd: record.cwd,
    signal,
    revision,
    ...(record.repoRoot && { repoRoot: record.repoRoot }),
    ...(artifactRoot && { artifactRoot }),
    ...(readDocument && {
      readDocument: async () => {
        signal.throwIfAborted();
        const document = await readDocument(signal);
        signal.throwIfAborted();
        return document;
      },
    }),
  }) as AdmittedSessionReadContext;
}
