/**
 * The registry that elects one instance per package to run its host surface.
 * - The host can select a registration owner before workspace followers see the registry.
 *   Only that owner contributes a host surface. Other workspace generations keep their local services.
 * - Serialize handoffs per package. Stop first unless both offers explicitly allow overlap.
 * - Retry a failed activation only when the standing offers or their ranks change.
 * - The registry lives as long as the host: `close` stops every activation, and an election with no
 *   offers, no running build, no rollback recipe and nothing in flight is forgotten.
 *
 * AVOID:
 * - Re-electing silently after a failure. A notice says why it stopped and what runs instead.
 * - Bringing back an offer its owner withdrew for good: only a replacement restores the previous build.
 * - Reaching for node:* or a host scope directly. The host supplies the activation site.
 */

import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { DiNodeCell, type DiSwapPolicy } from '@agimon-ai/po-di/lifecycle';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { Effect, Semaphore } from 'effect';

import { BrowserCapacityError } from '../../dataTypes/sharedResourceErrors';
import {
  PO_BROWSER_CAPACITY_CONTRACT,
  type BrowserCapacityResource,
  type BrowserResourceKind,
} from '../../extensions/sharedResource';
import { hostContributionExclusive, type PoHostContribution, type PoHostServices } from '../../schemas/hostServices';
import type { PoServerHostService } from '../../schemas/serverPlugin';
import type {
  PoHostCellFactory,
  PoProviderGate,
  PoServerScopeService,
  PoServiceBindingMetadata,
  PoServiceContract,
} from '../../schemas/serverScope';
import type { DiCellFactory, DiTransactionParticipant } from '../../schemas/serverTransaction';
import type { PoGenerationGate } from '../../server/generationGate';
import { LIVE_FACTORY_TIMEOUT_MS } from '../../server/liveImport';
import { projectAuthenticatedBindingMetadata } from '../../server/serverScopeProvenance';
import { hostTelemetryContext } from '../hostTelemetry';
import { createTransactionRegistry, type TransactionRegistryState } from '../transactionRegistry';
import { activate } from './activation';

/** Where one activation runs, opened by the host for each activation and disposed after it stops. */
export interface PoHostActivationSite {
  readonly scope: PoServerScopeService;
  readonly version?: (name: string) => unknown;
  readonly host: Pick<PoServerHostService, 'context' | 'registerApi'>;
  provide<T>(contract: PoServiceContract<T>, value: T, gate?: PoProviderGate): Promise<() => Promise<void>>;
  dispose(): Promise<void>;
}

/** Hub infrastructure, not a package offer. Elections must never replace the counters. */
export function createHostBrowserCapacity(
  {
    concurrency,
    maxWaiters,
    maxContexts = PO_BROWSER_CAPACITY_CONTRACT.limits.maxContexts,
    maxPages = PO_BROWSER_CAPACITY_CONTRACT.limits.maxPages,
  }: {
    readonly concurrency: number;
    readonly maxWaiters: number;
    readonly maxContexts?: number;
    readonly maxPages?: number;
  } = PO_BROWSER_CAPACITY_CONTRACT.limits,
  launches = 2,
  deadlineMs = 30_000,
): BrowserCapacityResource & { readonly reserve: (kind: BrowserResourceKind) => () => void } {
  if (
    ![concurrency, launches, deadlineMs, concurrency + maxWaiters, maxContexts, maxPages].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    !Number.isSafeInteger(maxWaiters) ||
    maxWaiters < 0
  )
    throw new RangeError('Invalid browser capacity limits');
  const admission = Semaphore.makeUnsafe(concurrency + maxWaiters);
  const slots = Semaphore.makeUnsafe(concurrency);
  const starting = Semaphore.makeUnsafe(launches);
  const acquire = Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.flatMap(admission.takeIfAvailable(1), (ok) =>
        ok
          ? Effect.void
          : Effect.fail(
              new BrowserCapacityError({
                reason: 'queue-full',
                message: 'Browser queue full. Close an unused browser and retry.',
              }),
            ),
      ),
      () => admission.release(1),
    );
    yield* slots.takeScoped(1);
    let held = true;
    const launched = Effect.suspend(() => {
      if (!held) return Effect.void;
      held = false;
      return Effect.asVoid(starting.release(1));
    }).pipe(Effect.uninterruptible);
    yield* Effect.acquireRelease(starting.take(1), () => launched, { interruptible: true });
    return { launched };
  }).pipe(
    Effect.timeout(deadlineMs),
    Effect.catchTag('TimeoutError', () =>
      Effect.fail(
        new BrowserCapacityError({
          reason: 'timeout',
          message: 'Browser capacity wait expired. Close an unused browser and retry.',
        }),
      ),
    ),
  );
  const reserved: Record<BrowserResourceKind, number> = { context: 0, page: 0 };
  const resourceLimits: Record<BrowserResourceKind, number> = { context: maxContexts, page: maxPages };
  const reserve = (kind: BrowserResourceKind): (() => void) => {
    if (kind !== 'context' && kind !== 'page') {
      throw new TypeError(`Invalid browser resource kind: ${String(kind)}`);
    }
    const active = reserved[kind];
    const limit = resourceLimits[kind];
    if (active >= limit) {
      throw new BrowserCapacityError({
        reason: kind === 'context' ? 'context-limit' : 'page-limit',
        message: `Browser ${kind} limit reached (${active}/${limit}). Close an unused ${kind} and retry.`,
      });
    }
    reserved[kind] = active + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      reserved[kind] -= 1;
    };
  };
  return { name: 'po/browser-capacity', acquire, reserve };
}

export interface CreateHostServicesRegistryOptions {
  /** The id of the scope a host serves (`host` or a workspace id); undefined for a host the server does not know. */
  identify(owner: PoServerHostService): string | undefined;
  /** Lower wins; undefined when the owner may not run the package's host surface now. */
  rank(ownerId: string, packageName: string): number | undefined;
  /** When supplied, only this workspace receives the registration capability for the package. */
  registrationOwner?(packageName: string): string | undefined;
  open(packageName: string, metadata?: PoServiceBindingMetadata): Promise<PoHostActivationSite>;
  onNotice(message: string): void;
  /** Hears each package whose active owner changed; undefined once none runs it. */
  onOwnersChanged?(packageName: string, ownerId: string | undefined): void;
  /** Bounds each activation and cleanup; defaults to the package factory limit. */
  timeoutMs?: number;
  /** Force stop-first even when both offers consent to overlap. */
  readonly exclusive?: boolean;
  /** Use the host scope coordinator to publish offer changes atomically with package changes. */
  readonly cellFactory?: PoHostCellFactory;
  /** The host tracer and logger that election and cleanup warnings report through. */
  readonly telemetry?: PoHostTelemetryService;
}

export interface PoHostServicesRegistry extends PoHostServices {
  /** @internal Observe ownership without submitting a contribution or acquiring a host resource. */
  followRegistration?(name: string, workspaceId: string, attach: () => void | (() => void)): () => void;
  /** The owner whose activation runs the package now. */
  owner(packageName: string): string | undefined;
  /** Elects again for the named packages, or every package offered or running; settles after each handoff. */
  reconcile(packageNames?: readonly string[]): Promise<void>;
  /** Stops every activation after the handoffs in flight; later offers are refused. Repeated calls share one result. */
  close(): Promise<void>;
}

export function resolveOfferHandoffPolicy(
  outgoing: PoHostContribution | undefined,
  incoming: PoHostContribution,
  forceExclusive = false,
): 'stop-first' | 'overlap' {
  return !forceExclusive && (!outgoing || outgoing.exclusive === false) && incoming.exclusive === false
    ? 'overlap'
    : 'stop-first';
}

/** @internal */
export interface Offer {
  readonly gate?: PoGenerationGate;
  readonly ownerId: string;
  readonly contribution: PoHostContribution;
  readonly order: number;
  readonly effectiveBuildIdentity: string;
  readonly metadata?: PoServiceBindingMetadata;
}

export interface Activation {
  readonly stop: () => Promise<void>;
}

interface Election {
  readonly cell: DiNodeCell<Offer, Activation>;
  readonly lock: Semaphore.Semaphore;
  /** The offer a withdrawal stopped, kept so the reload that re-offers can fall back to it. */
  retired: Offer | undefined;
  /** The last offer that failed to start; it is not tried again until the election changes. */
  failed: string | undefined;
  /** Handoffs scheduled and not yet settled; the election is never forgotten while one is. */
  pending: number;
}

/**
 * One `DiNodeCell` and one permit per package. A replacement that fails leaves the cell on its previous
 * generation (two-phase) or rebuilds the previous offer (exclusive), and only an offer still standing,
 * or one from the same owner, is ever rebuilt.
 * @internal Coordinator-aware overload.
 */
export function createHostServicesRegistry(
  options: CreateHostServicesRegistryOptions & { cellFactory: DiCellFactory },
): PoHostServicesRegistry & DiTransactionParticipant<PoHostServices>;
export function createHostServicesRegistry(options: CreateHostServicesRegistryOptions): PoHostServicesRegistry;
export function createHostServicesRegistry(options: CreateHostServicesRegistryOptions): PoHostServicesRegistry {
  const timeoutMs = options.timeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
  type Offers = ReadonlyMap<string, readonly Offer[]>;
  let live: TransactionRegistryState<Offers>;
  const offers = () => live.read();
  const elections = new Map<string, Election>();
  // Offers participate in the host transaction. Publish each activation separately
  // after mount succeeds and its eligibility is rechecked.
  const coordinator = new DiTransactionCoordinator<unknown>(() => false);
  const telemetry = hostTelemetryContext(options.telemetry);
  let offered = 0;
  let closing: Promise<void> | undefined;
  const notice = (error: unknown) => options.onNotice(describe(error));

  const electionOf = (packageName: string): Election => {
    let election = elections.get(packageName);
    if (election === undefined) {
      election = {
        cell: new DiNodeCell<Offer, Activation>(coordinator, {
          scopeId: 'host',
          nodeKey: packageName,
          timeoutMs,
          report: (issue) => options.onNotice(packageName + ' host retirement ' + issue.reason),
        }),
        lock: Semaphore.makeUnsafe(1),
        retired: undefined,
        failed: undefined,
        pending: 0,
      };
      elections.set(packageName, election);
    }
    return election;
  };

  const settle = async (packageName: string, election: Election) => {
    const { cell } = election;
    const current = () => offers().get(packageName) ?? [];
    const { best, epoch } = electOffer(options, packageName, current());
    const previous = cell.active?.recipe;
    if (epoch !== election.failed) election.failed = undefined;
    if (previous === best || election.failed !== undefined) return;
    if (!best) {
      // Only legacy, unscoped registrations support withdraw-before-reoffer rollback.
      if (previous && !previous.gate && !previous.metadata) election.retired = previous;
      await cell.stop();
      options.onOwnersChanged?.(packageName, undefined);
      return;
    }
    const eligible = (offer: Offer) =>
      offer.gate?.open !== false && options.rank(offer.ownerId, packageName) !== undefined;
    const standing = (offer: Offer) =>
      eligible(offer) &&
      (current().includes(offer) ||
        (!offer.metadata && !offer.gate && current().some((o) => o.ownerId === offer.ownerId)));
    const publish = async (offer: Offer, policy: DiSwapPolicy) => {
      // A same-owner replacement is not permission to publish a superseded candidate.
      const valid = () =>
        offer === best ? electOffer(options, packageName, current()).best === offer : standing(offer);
      const prepared = await cell.prepare(
        offer,
        policy,
        async (_, context) => {
          const activation = await activate(
            options,
            timeoutMs,
            packageName,
            offer,
            context.generationId,
            notice,
            valid,
          );
          context.own(activation.stop);
          return activation;
        },
        true,
      );
      try {
        if (!valid()) throw new Error('Host activation ended.');
        const tx = coordinator.begin();
        tx.prepareCommit([prepared.swap]);
        if (!tx.commit()) throw new Error('Stale activation.');
      } catch (error) {
        await prepared.abort();
        throw error;
      }
      election.retired = undefined;
      await prepared.afterCommit();
    };
    const policy =
      previous && (!eligible(previous) || (!current().includes(previous) && previous.ownerId !== best.ownerId))
        ? 'stop-first'
        : resolveOfferHandoffPolicy(previous?.contribution, best.contribution, options.exclusive);
    try {
      await publish(best, policy);
    } catch (error) {
      election.failed = epoch;
      options.onNotice(
        packageName + ' host surface from ' + best.ownerId + ' is unavailable (' + describe(error) + ')',
      );
      const fallback = previous ?? election.retired;
      if (fallback && standing(fallback)) {
        if (!cell.active) {
          try {
            await publish(fallback, 'stop-first');
          } catch (failure) {
            options.onNotice(packageName + ' could not run its previous build again (' + describe(failure) + ')');
          }
        }
        if (cell.active) {
          options.onNotice(packageName + ' host surface from ' + fallback.ownerId + ' runs its previous build again');
          if (policy === 'stop-first') options.onOwnersChanged?.(packageName, fallback.ownerId);
          return;
        }
      }
      if (cell.active) await cell.stop();
      if (previous) options.onOwnersChanged?.(packageName, undefined);
      return;
    }
    options.onOwnersChanged?.(packageName, best.ownerId);
  };

  const schedule = (packageName: string): Promise<void> => {
    if (closing !== undefined) return Promise.resolve();
    const election = electionOf(packageName);
    election.pending += 1;
    return Effect.runPromiseWith(telemetry)(
      Semaphore.withPermits(election.lock, 1)(Effect.promise(() => settle(packageName, election))),
    )
      .catch(notice)
      .finally(() => {
        election.pending -= 1;
        const idle =
          election.pending === 0 &&
          !election.cell.active &&
          election.retired === undefined &&
          !offers().has(packageName);
        // Nothing runs, nothing waits and no reload can fall back to it, so the cell holds no generation.
        if (idle && elections.get(packageName) === election) elections.delete(packageName);
      });
  };

  type Update = (name: string, change: (current: readonly Offer[]) => readonly Offer[]) => void;
  const update = (snapshot: Offers, name: string, change: Parameters<Update>[1]): Offers => {
    const current = snapshot.get(name) ?? [];
    const list = change(current);
    if (list === current) return snapshot;
    const next = new Map(snapshot);
    if (list.length) next.set(name, list);
    else next.delete(name);
    return next;
  };
  const registration =
    (write: Update): PoHostServices['register'] =>
    (owner, contribution, metadata, gate?: PoGenerationGate) => {
      if (owner.scope === 'session')
        throw new Error(`${contribution.packageName} cannot offer a host surface from a session.`);
      const { packageName } = contribution;
      if (metadata && (metadata.owner.kind !== 'package' || metadata.owner.packageName !== packageName))
        throw new Error('Unauthorized host contribution.');
      if (closing !== undefined) {
        options.onNotice(`${packageName} offered a host surface after the host stopped`);
        return () => undefined;
      }
      const ownerId = options.identify(owner);
      if (ownerId === undefined) {
        options.onNotice(`${packageName} offered a host surface from a host the server does not serve`);
        return () => undefined;
      }
      const detached = metadata ? projectAuthenticatedBindingMetadata(metadata) : undefined;
      const offer: Offer = {
        ownerId,
        contribution: Object.freeze({
          packageName,
          exclusive: hostContributionExclusive(contribution),
          activate: contribution.activate.bind(contribution),
        }),
        ...(gate ? { gate } : {}),
        order: ++offered,
        effectiveBuildIdentity: packageName + ':' + offered,
        ...(detached ? { metadata: detached } : {}),
      };
      write(packageName, (current) => [...current.filter((o) => o.ownerId !== ownerId), offer]);
      return () =>
        write(packageName, (current) => (current.includes(offer) ? current.filter((o) => o !== offer) : current));
    };

  const service = createTransactionRegistry<Offers, PoHostServices>(
    options.cellFactory,
    new Map(),
    (state) => {
      if (!state.staged) live = state;
      return {
        register: registration((name, change) => {
          if (state.aborted) return;
          const before = state.read();
          state.update((snapshot) => update(snapshot, name, change));
          if (!state.staged && state.read() !== before) void schedule(name);
        }),
      };
    },
    async (current, previous) => {
      const names = new Set([...current.keys(), ...previous.keys()]);
      await Promise.all([...names].filter((name) => current.get(name) !== previous.get(name)).map(schedule));
    },
  );
  // A parked follower holds only its callback. A handoff does not reload any workspace package.
  const followers = new Set<() => void>();
  const followRegistration = (name: string, workspaceId: string, attach: () => void | (() => void)) => {
    let selected = false;
    let detach: (() => void) | void;
    const update = () => {
      const next = !closing && options.registrationOwner?.(name) === workspaceId;
      if (next === selected) return;
      selected = next;
      if (next) detach = attach();
      else detach?.();
    };
    update();
    followers.add(update);
    return () => {
      if (followers.delete(update) && selected) detach?.();
    };
  };
  return {
    ...service,
    ...(options.registrationOwner && { followRegistration }),
    owner: (packageName) => elections.get(packageName)?.cell.active?.recipe.ownerId,
    async reconcile(packageNames) {
      const snapshot = [...followers];
      for (const update of snapshot) {
        try {
          update();
        } catch (error) {
          notice(error);
        }
      }
      const names = packageNames ?? [...new Set([...offers().keys(), ...elections.keys()])];
      await Promise.all(names.map(schedule));
    },
    close() {
      closing ??= (async () => {
        live.update(() => new Map());
        await Promise.all(
          [...elections].map(([packageName, election]) =>
            Effect.runPromiseWith(telemetry)(
              Semaphore.withPermits(
                election.lock,
                1,
              )(
                Effect.promise(async () => {
                  const running = election.cell.active !== undefined;
                  await election.cell.stop();
                  if (running) options.onOwnersChanged?.(packageName, undefined);
                }),
              ),
            ).catch(notice),
          ),
        );
        elections.clear();
      })();
      return closing;
    },
  };
}
function electOffer(
  options: CreateHostServicesRegistryOptions,
  packageName: string,
  offers: readonly Offer[],
): { best: Offer | undefined; epoch: string } {
  const epoch: string[] = [];
  let best: { offer: Offer; rank: number } | undefined;
  for (const offer of offers) {
    const rank = offer.gate?.open === false ? undefined : options.rank(offer.ownerId, packageName);
    epoch.push(offer.order + ':' + String(rank));
    if (rank === undefined) continue;
    if (best === undefined || rank < best.rank || (rank === best.rank && offer.order < best.offer.order))
      best = { offer, rank };
  }
  return { best: best?.offer, epoch: epoch.join(',') };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
