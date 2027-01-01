import { acquireConfigStore } from '@agimon-ai/po-config/configStore';
import {
  parseStoredAssistant,
  type PoHubDormantSession,
  type PoHubSessionScope,
  type PoHubSessionService,
} from '@agimon-ai/po-core/hubChannel';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoHostContributionActivation,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { type ScopedPoDbNamespace, usePoDb } from '@agimon-ai/po-db';
import { Cause, type Context, Effect, Exit, Semaphore } from 'effect';

import { WakeOperationError } from '../../dataTypes/wakeRootErrors';
import { PO_WAKE_ALARM_CONTRACT, type PoWakeAlarm } from '../../schemas/wakeAlarm';
import { PO_WAKE_RECOVERY_CONTRACT, type WakeRecovery } from '../../schemas/wakeRecords';
import { wakePlacement } from '../wake/admission';
import { withWakeAlarm } from '../wakeAlarm';
import { bindWakeDeadlines, removeWakeSession, type WakeSettingsConfig } from '../wakeDeadlines';
import type { WakeDeadline, WakeOwner } from '../wakeDeadlines/type';
import { createWakeLoad } from '../wakeLoad';
import { bindWakeOpportunityStore } from '../wakeOpportunityStore';
import type { WakeOpportunityStore } from '../wakeOpportunityStore/type';
import { WAKE_ROOT_CONTRACT, type WakeRoot, type WakeRootOptions } from './type';

const HOST_ONLY = 'Assistant wake requires the host session directory.';
const RETRY_MS = 60_000;
/** Opening a sleeping session loads its whole history, so failed openings space out up to this. */
const MAX_REOPEN_MS = 60 * 60_000;
const MAX_CONCURRENT_OWNERS = 3;
const ownerKey = (row: WakeDeadline) => JSON.stringify([row.workspaceId, row.sessionId]);
type Invocation = Context.Service.Shape<typeof PoInvocation>;
const operation = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new WakeOperationError({ cause }) });

export function createWakeRootValue(
  scopes: () => readonly PoHubSessionScope[],
  onError: (error: unknown) => void,
  timer?: {
    invocation: Invocation;
    store: ReturnType<typeof bindWakeDeadlines>;
    opportunities?: WakeOpportunityStore;
    recoveryScope?: Pick<PoServerScopeService, 'follow'>;
    alarm: PoWakeAlarm;
    sessions: PoHubSessionService;
  },
  now: () => number = Date.now,
  options?: WakeRootOptions,
): WakeRoot & { start(): Promise<() => void> } {
  const awaitDeliveries = options?.awaitDeliveries ?? false;
  const attached = new Map<
    string,
    {
      changed: (workspaceId: string) => void;
      due?: Parameters<WakeRoot['attach']>[2];
      recovery?: Parameters<WakeRoot['attach']>[3];
    }
  >();
  const liveSession = ({ sessionId, workspaceId }: WakeOwner) =>
    scopes().find((entry) => entry.sessionId === sessionId && entry.workspaceId === workspaceId);
  // po-assistant-terminology: ignore - po-core hub session scope field
  const trustedAssistantSession = (owner: WakeOwner) => liveSession(owner)?.bot;
  const watchers = new Map<string, Set<() => void>>();
  let disposed = false;
  let draining: Promise<void> | undefined;
  const inFlightOwners = new Set<string>();
  const inFlightRequests = new Set<string>();
  const queuedOwners = new Map<string, WakeDeadline[]>();
  const load = createWakeLoad(now);
  /** Sleeping sessions this root opened without delivering a wake, and when it may open them again. */
  const reopens = new Map<string, { failures: number; at: number }>();
  const inFlightTasks = new Set<Promise<void>>();
  const arming = Semaphore.makeUnsafe(1);
  const nextArmAt = () =>
    Effect.gen(function* () {
      if (!timer) return undefined;
      const nextAt = yield* operation(() => timer.store.next());
      if (nextAt === undefined) return undefined;
      if (inFlightOwners.size === 0 && inFlightRequests.size === 0) return nextAt;
      const currentNow = now();
      if (nextAt > currentNow) return nextAt;
      // Avoid hot-looping on overdue rows that are already in flight or waiting for a concurrency slot.
      const rows = yield* operation(() => timer.store.due(Number.MAX_SAFE_INTEGER));
      const slotsAvailable = inFlightOwners.size < MAX_CONCURRENT_OWNERS;
      for (const row of rows) {
        const key = ownerKey(row);
        if (inFlightOwners.has(key) || inFlightRequests.has(row.requestId)) continue;
        if (slotsAvailable || row.at > currentNow) return row.at;
      }
      return undefined;
    });
  const arm = (fallback = false) =>
    Effect.gen(function* () {
      if (!timer || disposed) return;
      const at = fallback ? now() + RETRY_MS : yield* nextArmAt();
      if (!disposed) yield* operation(() => timer.alarm.arm(at));
    }).pipe(arming.withPermits(1));
  const run = async (program: Effect.Effect<void, WakeOperationError>) => {
    if (!timer || disposed) return;
    // Alarm delivery and rearming belong to the host, not the request that changed a session.
    const exit = await timer.invocation.runExit(program, { detached: true });
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      throw error instanceof WakeOperationError ? error.cause : error;
    }
  };
  let rearming: Promise<void> | undefined;
  let rearmDirty = false;
  let rearmFallback = false;
  const flushArms = async () => {
    try {
      do {
        const fallback = rearmFallback;
        rearmDirty = false;
        rearmFallback = false;
        try {
          await run(arm(fallback));
        } catch (error) {
          if (!rearmDirty) throw error;
          onError(error);
        }
      } while (rearmDirty && !disposed);
    } finally {
      rearming = undefined;
    }
  };
  const rearm = (fallback = false) => {
    rearmDirty = true;
    rearmFallback ||= fallback;
    return (rearming ??= flushArms());
  };
  let provider: WakeRecovery | undefined;
  let syncing = Promise.resolve();
  const syncRecovery = () => {
    const sync = async () => {
      const source = provider;
      if (!timer || !source || disposed) return;
      const rows = await timer.store.due(Number.MAX_SAFE_INTEGER);
      const wanted = new Map(
        (await source.deadlines()).map((row) => [JSON.stringify([row.workspaceId, row.sessionId]), row]),
      );
      for (const row of rows) {
        if (disposed || source !== provider) return;
        if (row.slot !== 'recovery') continue;
        const next = wanted.get(ownerKey(row));
        if (!next) await timer.store.complete(row);
        else if (next.at === row.at) wanted.delete(ownerKey(row));
      }
      for (const row of wanted.values()) {
        if (disposed || source !== provider) return;
        await timer.store.schedule(row, 'recovery', row.at);
      }
    };
    return (syncing = syncing.then(sync, sync));
  };
  type OwnerDelivery = { opened?: true; failed?: true; release?: () => Promise<void>; settlements: Promise<void>[] };
  /** When to retry. A session that was already live is cheap to ask again; one opened for this wake is not. */
  const retryAt = (row: WakeDeadline, owner: OwnerDelivery) => {
    if (!owner.opened) return now() + RETRY_MS;
    const key = ownerKey(row);
    const last = reopens.get(key);
    // Wakes that shared one opening count as one failure.
    if (owner.failed && last) return last.at;
    owner.failed = true;
    const failures = (last?.failures ?? 0) + 1;
    const at = now() + Math.min(RETRY_MS * 2 ** (failures - 1), MAX_REOPEN_MS);
    reopens.set(key, { failures, at });
    return at;
  };
  const deliver = (row: WakeDeadline, owner: OwnerDelivery) =>
    Effect.gen(function* () {
      if (!timer) return;
      const { sessions, store } = timer;
      const current = async () => !disposed && (await store.current(row)) && !disposed;
      const drop = async () => {
        await store.complete(row);
        reopens.delete(ownerKey(row));
        load.dropped(row);
      };
      if (!(yield* operation(current))) return load.dropped(row);
      if (row.slot === 'recovery') {
        const source = provider;
        if (!source) return yield* operation(() => store.complete(row, now() + RETRY_MS, true));
        yield* operation(async () => {
          await source.due(row, async (kind, key, verify) => {
            const eligible = async () => provider === source && (await current()) && (await verify());
            const sid = row.sessionId;
            if (!liveSession(row)) {
              const saved = sessions
                .dormant?.()
                .find((entry) => entry.sessionId === sid && entry.workspaceId === row.workspaceId);
              // po-assistant-terminology: ignore - persisted session field
              if (
                !parseStoredAssistant(saved?.bot) ||
                scopes().some((entry) => entry.sessionId === sid) ||
                !sessions.release ||
                !(await eligible())
              )
                return false;
              if ((await sessions.revive?.(sid, { automatic: true })) !== 'revived') return false;
              owner.release = async () => {
                await sessions.release?.(sid, { onlyIfIdle: true });
              };
            }
            const submit = attached.get(sid)?.recovery;
            const valid = async () => {
              const state = await sessions.readExecutionState?.(sid);
              return (
                !!state &&
                wakePlacement(state, now()).kind === 'normal' &&
                (await eligible()) &&
                !!trustedAssistantSession(row) &&
                attached.get(sid)?.recovery === submit
              );
            };
            if (!submit || !(await valid())) return false;
            const result = await submit(kind, key, valid);
            if (!result) return false;
            owner.settlements.push(result.settled.catch(onError));
            return true;
          });
          await syncRecovery();
        });
        return load.handled(row);
      }
      const snapshot = scopes();
      const live = (entries = scopes()) =>
        entries.find((entry) => entry.sessionId === row.sessionId && entry.workspaceId === row.workspaceId);
      let revived = false;
      let target = live(snapshot);
      if (!target) {
        if (snapshot.some((entry) => entry.sessionId === row.sessionId)) return yield* operation(drop);
        if (!(yield* operation(current))) return;
        const saved = sessions
          .dormant?.()
          .find((entry) => entry.sessionId === row.sessionId && entry.workspaceId === row.workspaceId);
        if (!saved || !sessions.revive) {
          if (!saved && sessions.directoryReady?.(row.workspaceId)) return yield* operation(drop);
          return yield* operation(() => store.complete(row, now() + RETRY_MS, true));
        }
        // po-assistant-terminology: ignore - persisted session field
        if (!parseStoredAssistant(saved.bot)) return yield* operation(drop);
        const reopen = reopens.get(ownerKey(row));
        if (reopen && reopen.at > now()) return yield* operation(() => store.complete(row, reopen.at, true));
        owner.opened = true;
        const result = yield* operation(() => sessions.revive!(row.sessionId, { automatic: true }));
        target = live();
        revived = result === 'revived' || !!target;
      }
      if (revived)
        owner.release = async () => {
          await sessions.release?.(row.sessionId, { onlyIfIdle: true });
        };
      // po-assistant-terminology: ignore - po-core hub session scope field
      if (target && !target.bot) return yield* operation(drop);
      const due = attached.get(row.sessionId)?.due;
      const state = target && (yield* operation(async () => sessions.readExecutionState?.(row.sessionId)));
      const placement = wakePlacement(state, now());
      if (placement.kind === 'defer' && placement.reason !== 'session_busy')
        onError(new Error('[po-wake] deferred: ' + placement.reason));
      if (!target || !due || placement.kind === 'defer')
        return yield* operation(() => store.complete(row, retryAt(row, owner), true));
      if (!(yield* operation(current))) return;
      // po-assistant-terminology: ignore - po-core hub session scope field
      if (!live()?.bot || attached.get(row.sessionId)?.due !== due)
        return yield* operation(() => store.complete(row, retryAt(row, owner), true));
      const result = yield* operation(() => due(row, current));
      if (result.settled) owner.settlements.push(result.settled.catch(onError));
      const nextAt = result.retry ? (result.nextAt ?? retryAt(row, owner)) : result.nextAt;
      yield* operation(() => store.complete(row, nextAt, result.retry));
      // A retry is still waiting. The wait ends only when the wake was handled.
      if (!result.retry) {
        reopens.delete(ownerKey(row));
        load.handled(row, result.settled);
      }
    }).pipe(Effect.uninterruptible);
  const finishOwner = async (owner: OwnerDelivery) => {
    if (!owner.release) return;
    if (owner.settlements.length) void Promise.all(owner.settlements).then(owner.release).catch(onError);
    else await owner.release().catch(onError);
  };
  const deliverOwner = (key: string, group: WakeDeadline[], onFallback: () => void, owner: OwnerDelivery) =>
    Effect.gen(function* () {
      if (!timer) return;
      const { store } = timer;
      let activeRequestId: string | undefined;
      yield* Effect.gen(function* () {
        for (const row of group) {
          if (disposed) break;
          if (inFlightRequests.has(row.requestId)) continue;
          if (activeRequestId) inFlightRequests.delete(activeRequestId);
          activeRequestId = row.requestId;
          inFlightOwners.add(key);
          inFlightRequests.add(row.requestId);
          yield* deliver(row, owner).pipe(
            Effect.catch((error) => {
              onError(error.cause);
              return operation(() => store.complete(row, retryAt(row, owner), true));
            }),
            Effect.catch((error) =>
              Effect.sync(() => {
                onError(error.cause);
                onFallback();
              }),
            ),
          );
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeRequestId) inFlightRequests.delete(activeRequestId);
            if (awaitDeliveries) inFlightOwners.delete(key);
          }),
        ),
      );
    });
  const launchOwner = (key: string, group: WakeDeadline[]) => {
    const first = group[0];
    if (!first || disposed || inFlightOwners.has(key) || inFlightRequests.has(first.requestId)) return;
    // Reserve the slot synchronously so concurrent drain scans never exceed MAX_CONCURRENT_OWNERS.
    inFlightOwners.add(key);
    inFlightRequests.add(first.requestId);
    let needsFallbackArm = false;
    const owner: OwnerDelivery = { settlements: [] };
    const task = run(
      Effect.gen(function* () {
        // Transfer the request reservation to the per-row loop.
        inFlightRequests.delete(first.requestId);
        yield* deliverOwner(
          key,
          group,
          () => {
            needsFallbackArm = true;
          },
          owner,
        );
      }),
    )
      .catch((error) => {
        needsFallbackArm = true;
        onError(error);
      })
      // Releasing a revived session can interrupt the invocation that borrowed its services.
      // Finish every due row first and hold the owner slot until idle release completes.
      .finally(() => finishOwner(owner))
      .finally(() => {
        inFlightTasks.delete(task);
        inFlightRequests.delete(first.requestId);
        inFlightOwners.delete(key);
        if (!disposed) {
          pumpQueued();
          void rearm(needsFallbackArm).catch(onError);
        }
      });
    inFlightTasks.add(task);
  };
  const byRank = (owners: ReadonlyMap<string, WakeDeadline[]>) =>
    [...owners].toSorted(([, a], [, b]) => load.rank(a) - load.rank(b));
  const pumpQueued = () => {
    if (disposed) return;
    for (const [key, group] of byRank(queuedOwners)) {
      if (inFlightOwners.size >= MAX_CONCURRENT_OWNERS) break;
      queuedOwners.delete(key);
      if (inFlightOwners.has(key)) continue;
      const eligible = group.filter((row) => !inFlightRequests.has(row.requestId));
      if (eligible.length > 0) launchOwner(key, eligible);
    }
  };
  const drain = () => {
    if (!timer || disposed) return Promise.resolve();
    const { store } = timer;
    // All notifications for the active scan await the same host invocation.
    draining ??= run(
      Effect.gen(function* () {
        const stored = yield* operation(() => store.due(Number.MAX_SAFE_INTEGER));
        const dueBy = now();
        const rows = stored.filter((row) => row.at <= dueBy);
        load.prune(stored);
        load.due(rows);
        const owners = new Map<string, WakeDeadline[]>();
        for (const row of rows) {
          const key = ownerKey(row);
          if (inFlightOwners.has(key) || inFlightRequests.has(row.requestId)) continue;
          const group = owners.get(key);
          if (group) group.push(row);
          else owners.set(key, [row]);
        }
        if (awaitDeliveries) {
          let needsFallbackArm = false;
          yield* Effect.forEach(
            byRank(owners),
            ([key, group]) => {
              const owner: OwnerDelivery = { settlements: [] };
              return deliverOwner(
                key,
                group,
                () => {
                  needsFallbackArm = true;
                },
                owner,
              ).pipe(Effect.ensuring(Effect.promise(() => finishOwner(owner))));
            },
            { concurrency: MAX_CONCURRENT_OWNERS, discard: true },
          );
          yield* arm(needsFallbackArm);
          return;
        }
        for (const [key, group] of byRank(owners)) {
          if (inFlightOwners.size < MAX_CONCURRENT_OWNERS) {
            queuedOwners.delete(key);
            launchOwner(key, group);
          } else {
            queuedOwners.set(key, group);
          }
        }
        yield* arm(false);
      }).pipe(
        Effect.catch((error) => {
          onError(error.cause);
          return arm(true);
        }),
      ),
    )
      .catch(onError)
      .finally(() => {
        draining = undefined;
      });
    return draining;
  };
  return {
    trustedAssistantSession,
    attach(sessionId, recover, due, recovery) {
      let recovering = false;
      let dirty = false;
      const active = () => !disposed && attached.get(sessionId) === callbacks;
      const trusted = (workspaceId: string) => !!trustedAssistantSession({ sessionId, workspaceId });
      const refresh = async (workspaceId: string) => {
        recovering = true;
        try {
          do {
            dirty = false;
            try {
              await recover();
              if (active()) await rearm();
            } catch (error) {
              onError(error);
            }
          } while (dirty && active() && trusted(workspaceId));
        } finally {
          recovering = false;
        }
      };
      const callbacks = {
        due,
        recovery,
        changed(workspaceId: string) {
          if (!trusted(workspaceId)) return;
          if (recovering) dirty = true;
          else void refresh(workspaceId);
        },
      };
      attached.set(sessionId, callbacks);
      return () => {
        if (attached.get(sessionId) === callbacks) attached.delete(sessionId);
      };
    },
    watch(sessionId, listener) {
      const listeners = watchers.get(sessionId) ?? new Set();
      watchers.set(sessionId, listeners.add(listener));
      return () => {
        listeners.delete(listener);
        if (!listeners.size && watchers.get(sessionId) === listeners) watchers.delete(sessionId);
      };
    },
    sessionChanged(owner) {
      const { sessionId, workspaceId } = owner;
      if (disposed) return;
      for (const listener of watchers.get(sessionId) ?? []) listener();
      attached.get(sessionId)?.changed(workspaceId);
      if (!timer) return;
      // A role transition may reopen the session or update only its dormant record.
      // Never infer eligibility from provenance, or revocation from a directory miss.
      const live = liveSession(owner);
      const record =
        live ??
        timer.sessions.dormant?.().find((entry) => entry.sessionId === sessionId && entry.workspaceId === workspaceId);
      if (!record) return;
      // po-assistant-terminology: ignore - host session marker
      const trusted = parseStoredAssistant(record.bot);
      if (trusted && live) return;
      const change = trusted ? timer.store.ensureStartupReminder(owner, now()) : timer.store.cancelAll(owner);
      void change.then(() => rearm()).catch(onError);
    },
    async wakeSoon(owner) {
      if (disposed || !timer || liveSession(owner)) return;
      const saved = timer.sessions
        .dormant?.()
        .find((entry) => entry.sessionId === owner.sessionId && entry.workspaceId === owner.workspaceId);
      // po-assistant-terminology: ignore - persisted session field
      if (!saved || !parseStoredAssistant(saved.bot)) return;
      // New work is a reason to try again now.
      reopens.delete(JSON.stringify([owner.workspaceId, owner.sessionId]));
      await timer.store.bringForward(owner, now());
      await rearm();
    },
    async schedule(owner, slot, at, preserve) {
      if (disposed || !trustedAssistantSession(owner)) return;
      await timer?.store.schedule(owner, slot, at, preserve);
      await rearm();
    },
    async cancel(owner, slot) {
      if (disposed) return;
      await timer?.store.cancel(owner, slot);
      await rearm();
    },
    planned: async (owner) => (disposed ? undefined : await timer?.store.planned(owner)),
    deadlines: async (owner) => (disposed || !timer ? [] : await timer.store.list(owner)),
    async plan(owner, plan) {
      if (disposed || !timer || !trustedAssistantSession(owner)) return false;
      const written = await timer.store.plan(owner, plan);
      await rearm();
      return written;
    },
    async dropModelPlan(owner) {
      if (disposed) return;
      await timer?.store.dropModelPlan(owner);
      await rearm();
    },
    planner: async () => (disposed || !timer ? {} : await timer.store.planner()),
    async setPlanner(settings, expected) {
      if (disposed || !timer) throw new Error('Wake host storage is unavailable.');
      await timer.store.setPlanner(settings, expected);
    },
    evaluator: async () => (disposed || !timer ? {} : await timer.store.evaluator()),
    async setEvaluator(settings, expected) {
      if (disposed || !timer) throw new Error('Wake host storage is unavailable.');
      await timer.store.setEvaluator(settings, expected);
    },
    load: () => load.read(),
    ...(timer?.opportunities ? { opportunities: timer.opportunities } : {}),
    ...(timer?.sessions.submitScoped ? { submitScoped: timer.sessions.submitScoped.bind(timer.sessions) } : {}),
    readExecutionState: async (sessionId) =>
      disposed || !timer ? undefined : await timer.sessions.readExecutionState?.(sessionId),
    async start() {
      const unsubscribe = timer?.alarm.onAlarm(drain);
      const stopRecovery = timer?.recoveryScope?.follow(PO_WAKE_RECOVERY_CONTRACT, (source) => {
        provider = source;
        const refresh = () => {
          void syncRecovery()
            .then(() => rearm())
            .catch(onError);
        };
        const detach = source.onChanged(refresh);
        refresh();
        return () => {
          detach();
          if (provider === source) provider = undefined;
        };
      });
      let stopReady: (() => void) | undefined;
      const stop = () => {
        disposed = true;
        queuedOwners.clear();
        stopRecovery?.();
        stopReady?.();
        unsubscribe?.();
      };
      try {
        // PoInvocation is not live until the host finishes mounting this layer.
        if (timer) {
          const { sessions, store, alarm } = timer;
          const reconcile = async () => {
            if (disposed) return;
            // Snapshot request IDs before reading the catalog so cleanup cannot delete replacement plans.
            const deadlines = await store.due(Number.MAX_SAFE_INTEGER);
            // The Node registry retains live records. A live scope overrides its saved designation.
            const owners = new Map<string, PoHubSessionScope | PoHubDormantSession>(
              sessions.dormant?.().map((entry) => [entry.sessionId, entry]),
            );
            for (const entry of scopes()) owners.set(entry.sessionId, entry);
            for (const row of deadlines) {
              if (disposed) return;
              if (row.slot === 'recovery') continue;
              const owner = owners.get(row.sessionId);
              // po-assistant-terminology: ignore - host session marker
              if (owner?.workspaceId === row.workspaceId && !parseStoredAssistant(owner.bot)) await store.complete(row);
            }
            for (const owner of owners.values()) {
              if (disposed) return;
              const { workspaceId, sessionId } = owner;
              // po-assistant-terminology: ignore - host session marker
              if (workspaceId && parseStoredAssistant(owner.bot))
                await store.ensureStartupReminder({ workspaceId, sessionId }, now());
            }
          };
          if (!sessions.onSessionsReady) await reconcile();
          await syncing;
          await alarm.arm(await store.next());
          stopReady = sessions.onSessionsReady?.(() => {
            void reconcile()
              .then(() => rearm())
              .catch(onError);
          });
        }
        return stop;
      } catch (error) {
        stop();
        throw error;
      }
    },
  };
}

async function wakeRootForHost(
  invocation: Invocation,
  host: PoServerHostService['context'],
  db: ScopedPoDbNamespace,
  alarm: PoWakeAlarm,
  now: () => number,
  options?: WakeRootOptions,
  config?: WakeSettingsConfig,
  recoveryScope?: Pick<PoServerScopeService, 'follow'>,
) {
  const sessions = host.sessionService;
  const scopes = sessions?.scopes?.bind(sessions);
  if (host.scope !== 'host' || !sessions || !scopes) throw new Error(HOST_ONLY);
  const store = bindWakeDeadlines(db, config);
  const opportunities = bindWakeOpportunityStore(db);
  return createWakeRootValue(
    scopes,
    (error) => host.onNotice(`Wake: ${error instanceof Error ? error.message : String(error)}`),
    { invocation, store, opportunities, sessions, alarm, recoveryScope },
    now,
    options,
  );
}

const PACKAGE_NAME = '@agimon-ai/po-wake';

async function activateRoot(
  invocation: Invocation,
  scope: Pick<PoServerScopeService, 'follow' | 'resolve'>,
  host: PoServerHostService['context'],
  db: ScopedPoDbNamespace,
  now: () => number,
  publish: (root: WakeRoot) => Promise<() => Promise<void>>,
): Promise<() => void | Promise<void>> {
  const onError = (error: unknown) => host.onNotice(`Wake: ${error instanceof Error ? error.message : String(error)}`);
  return withWakeAlarm(
    scope,
    async (alarm) => {
      const root = await wakeRootForHost(
        invocation,
        host,
        db,
        alarm,
        now,
        { awaitDeliveries: Boolean(scope.resolve(PO_WAKE_ALARM_CONTRACT)) },
        // Planner and evaluator choices live in the host config.yaml under wake.*, resolved at each call.
        acquireConfigStore(scope, { prefix: ['wake'], defaultWriteLayer: 'host' }),
        scope,
      );
      const withdraw = await publish(root);
      try {
        const stop = await root.start();
        return async () => {
          stop();
          await withdraw();
        };
      } catch (error) {
        await withdraw();
        throw error;
      }
    },
    onError,
    now,
  );
}

/**
 * The host wake root, offered from `level`. With a host services registry the host elects one instance to own
 * the deadlines; without one, the host level binds the root itself. The root value is empty: sessions read the
 * published `WAKE_ROOT_CONTRACT`.
 */
export function createWakeRoot(level: 'host' | 'workspace', now: () => number = Date.now) {
  return Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope !== level) return undefined;
    const registry = scope.resolve(PO_HOST_SERVICES_CONTRACT);
    if (!registry && level !== 'host') return undefined;
    // Only the elected host may own the prefix's single session removal hook.
    const bind = ({ scope, host, provide }: Pick<PoHostContributionActivation, 'scope' | 'host' | 'provide'>) => {
      const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
      const stop = usePoDb(scope, {
        onSessionRemoved: removeWakeSession,
        onUnavailable: (message, error) =>
          host.context.onNotice(`Wake: ${message}${error === undefined ? '' : `: ${describe(error)}`}`),
        onBind: (db) =>
          activateRoot(invocation, scope, host.context, db, now, (root) => provide(WAKE_ROOT_CONTRACT, root)),
      });
      return stop;
    };
    const stop = registry
      ? registry.register(
          host,
          { packageName: PACKAGE_NAME, activate: bind },
          { owner: scope.owner, contracts: [WAKE_ROOT_CONTRACT] },
        )
      : bind({ scope, host, provide: (contract, value) => scope.provide(contract, value) });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return undefined;
  });
}
