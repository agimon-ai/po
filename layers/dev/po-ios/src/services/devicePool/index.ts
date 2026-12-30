import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { Cache, Effect, Schedule, Semaphore } from 'effect';

import {
  IOS_DEVICE_NAME_PREFIX,
  IOS_POOL_DEFAULTS,
  JANITOR_INTERVAL_MS,
  ORPHAN_GRACE_MS,
  QUEUE_POLL_MS,
} from '../../constants/ios';
import { DevicePoolFailure, IosError } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import { withPermit } from '../iosPermit';
import { installedBundles } from '../poolStore';
import type { DeviceRow, DeviceSpecRow, LeaseRow, NewLease } from '../poolStore/type';
import { resolveDeviceSpec } from '../simctl';
import type { SimRuntime } from '../simctl/type';
import type { AcquireOptions, DevicePoolOptions, IosLease, InventoryPool, PoolConfig } from './type';

/** Fills unset pool settings with the defaults; po-config already validated the ones the person set. */
export function resolvePoolConfig(raw: Partial<PoolConfig> | undefined): PoolConfig {
  const merged = { ...IOS_POOL_DEFAULTS, ...raw };
  const maxBooted = Math.min(merged.maxBooted, merged.maxDevices);
  return { ...merged, maxBooted, minBooted: Math.min(merged.minBooted, maxBooted) };
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `...SimDeviceType.iPhone-16-Pro` reads `iPhone 16 Pro`; used until the runtime catalog is known. */
const identifierTail = (identifier: string) => identifier.split('.').pop()?.replaceAll('-', ' ') ?? '';

/** Display names for a stored device type and runtime: the catalog's names, else a readable form of the identifiers. */
function simulatorNames(catalog: readonly SimRuntime[] | undefined, deviceType: string, runtime: string) {
  const known = catalog?.find((candidate) => candidate.identifier === runtime);
  const type = known?.supportedDeviceTypes.find((candidate) => candidate.identifier === deviceType);
  const fallback = identifierTail(runtime).replace(/^(\w+) (\d+) (\d+)/u, '$1 $2.$3');
  return { deviceType: type?.name ?? identifierTail(deviceType), runtime: known?.name ?? fallback };
}

export function createDevicePool(options: DevicePoolOptions): InventoryPool {
  const { store, simctl, probe, config, serverId } = options;
  const availability = { ...options.availability };
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? QUEUE_POLL_MS;
  const notice = (message: string) => options.onNotice?.(`iOS pool: ${message}`);
  const supported = probe.platform === 'darwin';
  const wakers = new Set<() => void>();
  const orphans = new Map<string, number>();
  const queues = new Map<string, { sem: Semaphore.Semaphore; users: number }>();
  const acquisitions = new Set<Promise<unknown>>();
  const operations = new Set<Promise<unknown>>();
  let spec: DeviceSpecRow | undefined;
  /** The runtimes `deviceSpec` already listed. Status reads it; it never lists runtimes itself, since it polls. */
  let catalog: readonly SimRuntime[] | undefined;
  const janitor = new AbortController();
  let scheduled: Promise<unknown> | undefined;
  let ticking: Promise<void> | undefined;
  /** The first janitor pass; admission waits for it so a restart never leases a device simctl shut down. */
  let ready: Promise<void> = Promise.resolve();
  let lastReap = 0;
  let stopped = false;
  let disposing: Promise<void> | undefined;
  /** The last failure message per janitor step, so a lasting failure is noticed once. */
  const failures = new Map<string, string>();

  const wake = () => {
    for (const waker of wakers) waker();
  };

  const waitForChange = (ms: number) =>
    Effect.callback<void>((resume) => {
      const done = () => {
        wakers.delete(done);
        resume(Effect.void);
      };
      wakers.add(done);
      return Effect.sync(() => {
        wakers.delete(done);
      });
    }).pipe(Effect.timeoutOption(ms));
  const requireSupported = () => {
    if (!supported) {
      throw new IosError({
        code: 'IOS_UNSUPPORTED_HOST',
        reason: `iOS simulators need macOS with Xcode; this server runs on ${probe.platform}.`,
      });
    }
  };

  const requireDevicectl = () => {
    if (options.devicectl === undefined) {
      throw new IosError({
        code: 'IOS_UNSUPPORTED_HOST',
        reason: 'Physical devices need devicectl, which this server does not run.',
      });
    }
    return options.devicectl;
  };

  const specLookup = Effect.runSync(
    Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: () =>
        Effect.gen(function* () {
          yield* tryPool(() => simctl.checkXcode());
          catalog = yield* tryPool(() => simctl.listRuntimes());
          spec = resolveDeviceSpec(catalog, config);
          return spec;
        }),
    }),
  );

  const track = async <T>(pending: Set<Promise<unknown>>, task: Promise<T>) => {
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
    }
  };

  const view = async (lease: LeaseRow): Promise<IosLease> => {
    const device = await store.getDevice(lease.udid);
    return {
      leaseId: lease.lease_id,
      kind: lease.kind,
      udid: lease.udid,
      name: device?.name ?? lease.udid,
      ...(lease.label === null ? {} : { label: lease.label }),
      acquiredAt: new Date(lease.acquired_at).toISOString(),
    };
  };

  // Only roll back a lease minted by this call; a reused root lease remains owned by the root.
  const discardAcquisition = async (lease: LeaseRow) => {
    try {
      await store.release(lease.lease_id, false, now());
    } catch (error) {
      notice(`could not roll back an unclaimed lease: ${errorMessage(error)}`);
    } finally {
      wake();
    }
  };

  const isServerAlive = async (pid: number, startedAt: string) => {
    if (!probe.isAlive(pid)) return false;
    if (startedAt === '') return true;
    const current = await probe.startedAt(pid);
    // A pid we cannot read is kept: only a proven death or a reused pid frees its devices.
    return current === undefined || current === startedAt;
  };

  const reapDeadServers = async () => {
    lastReap = now();
    for (const server of await store.listServers()) {
      if (server.server_id === serverId || (await isServerAlive(server.pid, server.started_at))) continue;
      await store.reapServer(server.server_id);
      notice(`reclaimed devices of stopped Po server pid ${String(server.pid)}.`);
      wake();
    }
  };

  /** Shuts down a device this server claimed for shutdown; an error leaves it `unknown` for the janitor. */
  const shutdownClaimed = async (udid: string) => {
    try {
      await simctl.shutdown(udid);
      await store.settle(udid, { state: 'shutdown', dirty: false, needsErase: false, now: now() });
    } catch (error) {
      await store.settle(udid, { state: 'unknown', dirty: true, needsErase: true, now: now() });
      notice(`could not shut down ${udid}: ${errorMessage(error)}`);
    }
  };

  const eraseClaimed = async (udid: string, booted: boolean) => {
    try {
      if (booted) await simctl.shutdown(udid);
      await simctl.erase(udid);
      await store.clearCaptureSuppression(udid);
      await store.settle(udid, { state: 'shutdown', dirty: false, needsErase: false, installed: [], now: now() });
    } catch (error) {
      await store.settle(udid, { state: 'unknown', dirty: true, needsErase: true, now: now() });
      notice(`could not erase ${udid}: ${errorMessage(error)}`);
      return false;
    }
    return true;
  };

  /** Default reset: terminate and uninstall what Po installed and reset privacy, keeping the device warm. */
  const clean = async (device: DeviceRow) => {
    if (device.needs_erase === 1 || device.state !== 'booted')
      return eraseClaimed(device.udid, device.state === 'booted');
    try {
      for (const bundleId of installedBundles(device)) {
        await simctl.terminate(device.udid, bundleId);
        await simctl.uninstall(device.udid, bundleId);
      }
      await simctl.resetPrivacy(device.udid);
      await store.settle(device.udid, { state: 'booted', dirty: false, needsErase: false, installed: [], now: now() });
    } catch (error) {
      notice(`app reset failed on ${device.udid}, erasing: ${errorMessage(error)}`);
      await eraseClaimed(device.udid, true);
    }
    return undefined;
  };

  const bootAndLease = async (udid: string, needsErase: boolean, lease: NewLease, signal?: AbortSignal) => {
    // The boot runs to the end even when the caller gives up, so the device is left warm, not half-booted.
    try {
      if (needsErase) {
        await simctl.erase(udid);
        await store.clearCaptureSuppression(udid);
      }
      await simctl.boot(udid);
    } catch (error) {
      await store.settle(udid, { state: 'unknown', dirty: true, needsErase: true, now: now() });
      throw error;
    }
    if (signal?.aborted) {
      await store.settle(udid, { state: 'booted', dirty: false, needsErase: false, installed: [], now: now() });
      wake();
      signal.throwIfAborted();
    }
    return store.finishBoot(udid, { ...lease, now: now() });
  };

  /** One admission attempt, in the plan's order: warm device, boot, create, evict the idlest, else nothing. */
  const tryAdmit = async (
    lease: NewLease,
    wanted: DeviceSpecRow,
    signal?: AbortSignal,
  ): Promise<LeaseRow | undefined> => {
    const warm = await store.leaseWarm(wanted, lease);
    if (warm !== undefined) return warm;
    const claim = { spec: wanted, serverId, cap: config.maxBooted, now: now() };
    const shutdown = await store.claimBoot(claim);
    if (shutdown !== undefined) return bootAndLease(shutdown.udid, shutdown.needs_erase === 1, lease, signal);
    const placeholder = `creating-${crypto.randomUUID()}`;
    const name = `${IOS_DEVICE_NAME_PREFIX}${placeholder.slice(-8)}`;
    if (await store.claimCreate({ ...claim, placeholder, name, maxDevices: config.maxDevices })) {
      let udid: string;
      try {
        udid = await simctl.create(name, wanted);
      } catch (error) {
        await store.deleteDevice(placeholder);
        throw error;
      }
      await store.adoptCreated(placeholder, udid);
      return bootAndLease(udid, false, lease, signal);
    }
    if ((await store.bootedCount()) >= (await store.effectiveCap(config.maxBooted))) {
      const evicted = await store.claimEvict(serverId, now());
      if (evicted !== undefined) {
        await shutdownClaimed(evicted);
        return tryAdmit(lease, wanted, signal);
      }
    }
    if (now() - lastReap > pollMs * 4) await reapDeadServers();
    return undefined;
  };

  const busy = async (owner: string) => {
    const holders = (await store.allLeases()).map((lease) => ({
      udid: lease.udid,
      ...(lease.label === null ? {} : { label: lease.label }),
      mine: lease.owner_root === owner,
      heldSeconds: Math.round((now() - lease.acquired_at) / 1000),
    }));
    return new IosError({
      code: 'IOS_POOL_BUSY',
      reason: `Every pool simulator is in use (maxBooted ${String(config.maxBooted)}). Release a lease you hold, retry later, or ask the person to raise ios.pool.maxBooted in ~/.po/config.yaml.`,
      details: { holders, queueDepth: await store.queueDepth(now()), maxBooted: config.maxBooted },
    });
  };

  const resolveLease = async (owner: string, leaseId?: string): Promise<LeaseRow> => {
    if (leaseId !== undefined) {
      const lease = await store.getLease(leaseId);
      if (lease === undefined) {
        throw new IosError({
          code: 'IOS_LEASE_LOST',
          reason: `Lease ${leaseId} is not held any more (released, or reclaimed after its server stopped). Call ios.acquire() again.`,
        });
      }
      if (lease.owner_root !== owner)
        throw new IosError({ code: 'IOS_NO_LEASE', reason: `Lease ${leaseId} belongs to another session.` });
      return lease;
    }
    const leases = await store.leasesOf(owner);
    if (leases.length === 0)
      throw new IosError({
        code: 'IOS_NO_LEASE',
        reason: 'This session holds no simulator. Call ios.acquire() first.',
      });
    if (leases.length > 1) {
      throw new IosError({
        code: 'IOS_INVALID_ARGUMENT',
        reason: `This session holds ${String(leases.length)} leases; pass leaseId (${leases.map((lease) => lease.lease_id).join(', ')}).`,
      });
    }
    return leases[0] as LeaseRow;
  };

  /** Calls and release share one queue, including session teardown outside the namespace. */
  const queueLease = <T>(owner: string, leaseId: string | undefined, work: (lease: LeaseRow) => Promise<T>) =>
    track(operations, runLease(owner, leaseId, work));

  async function runLease<T>(owner: string, leaseId: string | undefined, work: (lease: LeaseRow) => Promise<T>) {
    if (stopped) throw new IosError({ code: 'IOS_LEASE_LOST', reason: 'The iOS pool is stopping.' });
    const { lease_id: id } = await resolveLease(owner, leaseId);
    const queue = queues.get(id) ?? { sem: Semaphore.makeUnsafe(1), users: 0 };
    queues.set(id, queue);
    queue.users++;
    try {
      return await withPermit(options.invocation, queue.sem, async () => {
        if (stopped) throw new IosError({ code: 'IOS_LEASE_LOST', reason: 'The iOS pool is stopping.' });
        return work(await resolveLease(owner, id));
      });
    } finally {
      queue.users--;
      if (!queue.users && queues.get(id) === queue) queues.delete(id);
    }
  }

  const release = (owner: string, leaseId?: string, reset: 'apps' | 'erase' = 'apps') =>
    queueLease(owner, leaseId, async (lease) => {
      const result = await view(lease);
      // Hold the database lease until earlier native input is done. Failure leaves it held, never reusable.
      // An unfinalized recording must not keep the device leased; the file stays in the session artifacts.
      await options.recorder?.stop(lease.udid).catch((error: unknown) => notice(errorMessage(error)));
      if (lease.kind === 'simulator') await options.helper?.forget(lease.udid);
      else {
        await options.deviceRunner?.forget(lease.udid);
        await options.devicectl?.forgetConsole(lease.udid);
      }
      const udid = await store.release(lease.lease_id, reset === 'erase', now());
      // A physical device has no ios_device row: never reset or erase it.
      if (udid !== undefined && lease.kind === 'simulator') {
        const device = await store.claimDirty(serverId, udid);
        if (device !== undefined) await clean(device);
      }
      wake();
      return result;
    });

  async function releaseAll(owner: string) {
    if (stopped) return;
    for (const lease of await store.leasesOf(owner)) {
      if (stopped) return;
      await release(owner, lease.lease_id).catch((error: unknown) => notice(errorMessage(error)));
    }
  }

  const reconcile = async () => {
    // Rows first: a device that appears in between is only an orphan candidate until the next pass.
    const rows = await store.listDevices();
    const listed = await simctl.listDevices();
    const simState = new Map(listed.map((device) => [device.udid, device.state]));
    for (const row of rows) {
      const state = simState.get(row.udid);
      if (row.state === 'creating') continue;
      if (state === undefined) {
        await store.deleteDevice(row.udid);
        notice(`forgot ${row.udid}, which left the device set.`);
      } else if (row.claimed_by === null && row.state === 'booted' && state === 'Shutdown') {
        await store.syncState(row, 'shutdown');
      } else if (row.claimed_by === null && row.state === 'shutdown' && state === 'Booted') {
        await store.syncState(row, 'booted');
      }
    }
    const present = new Set(simState.keys());
    const known = new Set(rows.map((row) => row.udid));
    for (const udid of orphans.keys()) if (known.has(udid) || !present.has(udid)) orphans.delete(udid);
    for (const device of listed) {
      if (known.has(device.udid)) continue;
      const first = orphans.get(device.udid);
      if (first === undefined) orphans.set(device.udid, now());
      else if (now() - first >= ORPHAN_GRACE_MS) {
        orphans.delete(device.udid);
        await simctl
          .shutdown(device.udid)
          .catch((error: unknown) => notice(`orphan ${device.udid} did not shut down: ${errorMessage(error)}`));
        await simctl.remove(device.udid);
        notice(`deleted orphaned simulator ${device.udid}.`);
      }
    }
  };

  const tickOnce = async () => {
    if (!supported) return;
    const steps: [string, () => Promise<unknown>][] = [
      ['heartbeat', () => store.heartbeat(serverId, now())],
      ['reap', reapDeadServers],
      ['reconcile', reconcile],
      [
        'clean',
        async () => {
          while (!stopped) {
            const device = await store.claimDirty(serverId);
            if (!device) break;
            await clean(device);
          }
        },
      ],
      [
        'recover',
        async () => {
          while (!stopped) {
            const device = await store.claimUnknown(serverId);
            if (!device || !(await eraseClaimed(device.udid, true))) break;
          }
        },
      ],
      [
        'idle',
        async () => {
          const before = now() - config.idleShutdownMinutes * 60_000;
          while (!stopped) {
            const udid = await store.claimIdleShutdown(serverId, before, config.minBooted);
            if (!udid) break;
            await shutdownClaimed(udid);
          }
        },
      ],
    ];
    for (const [name, step] of steps) {
      if (stopped) return;
      try {
        await step();
        failures.delete(name);
      } catch (error) {
        // A lasting failure (such as Xcode setup still missing) is reported once, not every janitor pass.
        const message = `${name} failed: ${errorMessage(error)}`;
        if (failures.get(name) !== message) notice(message);
        failures.set(name, message);
      }
    }
    wake();
  };

  const tick = () => {
    if (stopped) return Promise.resolve();
    ticking ??= tickOnce().finally(() => {
      ticking = undefined;
    });
    return ticking;
  };

  const retireTicket = async (ticket: number) => {
    // A failed dequeue must not replace the native error or make a committed lease look ungranted.
    try {
      await store.dequeue(ticket);
    } catch (error) {
      // A claimed ticket does not expire on its own. Try expiring it so it cannot block the queue.
      await store
        .restoreWaitExpiry(ticket, now())
        .catch((restoreError: unknown) =>
          notice(`could not expire an acquisition ticket: ${errorMessage(restoreError)}`),
        );
      notice(`could not dequeue an acquisition ticket: ${errorMessage(error)}`);
    } finally {
      wake();
    }
  };
  function acquire(owner: string, settings: AcquireOptions = {}) {
    const { signal } = settings;
    let minted: LeaseRow | undefined;
    const held = () =>
      Effect.map(
        tryPool(() => store.leasesOf(owner)),
        (rows) => rows.find((row) => row.kind === 'simulator'),
      );
    const program = Effect.gen(function* () {
      requireSupported();
      if (stopped)
        return yield* Effect.fail(new IosError({ code: 'IOS_POOL_BUSY', reason: 'The iOS pool is stopping.' }));
      if (!settings.separate) {
        const existing = yield* held();
        if (existing) return yield* tryPool(() => view(existing));
      }
      yield* Effect.promise(() => ready);
      const wanted = spec ?? (yield* Effect.uninterruptible(Cache.get(specLookup, 'spec')));
      const deadline = now() + Math.max(0, settings.waitMs ?? config.waitTimeoutSeconds * 1000);
      const expiresAt = deadline + pollMs * 4;
      const ticket = yield* Effect.acquireRelease(
        tryPool(() => store.enqueue(owner, serverId, expiresAt)),
        (id) => Effect.promise(() => retireTicket(id)),
      );
      while (!stopped) {
        const atHead = yield* Effect.uninterruptible(tryPool(() => store.claimHead(ticket, now())));
        if (!settings.separate) {
          const existing = yield* held();
          if (existing) return yield* tryPool(() => view(existing));
        }
        if (atHead) {
          // A boot or DB commit must settle before interruption can retire the ticket.
          const lease = yield* Effect.uninterruptible(
            Effect.tap(
              tryPool(() =>
                tryAdmit(
                  { leaseId: crypto.randomUUID(), owner, serverId, label: settings.label ?? null, now: now() },
                  wanted,
                  signal,
                ),
              ),
              (row) =>
                Effect.sync(() => {
                  minted = row;
                }),
            ),
          );
          if (lease) return yield* tryPool(() => view(lease));
          yield* Effect.uninterruptible(tryPool(() => store.restoreWaitExpiry(ticket, expiresAt)));
        }
        if (stopped) break;
        const remaining = deadline - now();
        if (remaining <= 0) return yield* Effect.fail(yield* tryPool(() => busy(owner)));
        yield* waitForChange(Math.min(remaining, pollMs + Math.floor(Math.random() * (pollMs / 3))));
      }
      return yield* Effect.fail(new IosError({ code: 'IOS_POOL_BUSY', reason: 'The iOS pool is stopping.' }));
    });
    return invokeIos(options.invocation, Effect.scoped(program), signal).catch(async (error: unknown) => {
      if (minted) await discardAcquisition(minted);
      throw error;
    });
  }

  function acquireDevice(owner: string, udid: string, label?: string, signal?: AbortSignal) {
    let minted: LeaseRow | undefined;
    const program = Effect.gen(function* () {
      requireSupported();
      if (stopped) throw new IosError({ code: 'IOS_POOL_BUSY', reason: 'The iOS pool is stopping.' });
      signal?.throwIfAborted();
      // Existing leases survive exclusion; no preference grants approval for a new acquisition.
      const existing = (yield* tryPool(() => store.leasesOf(owner))).find(
        (lease) => lease.kind === 'device' && lease.udid === udid,
      );
      if (existing !== undefined) return yield* tryPool(() => view(existing));
      if (availability[udid] === 'excluded') {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: 'This phone is excluded from Po in the active global iOS settings.',
        });
      }
      const devicectl = requireDevicectl();
      const device = (yield* tryPool(() => devicectl.listDevices(signal))).find((candidate) => candidate.udid === udid);
      if (device === undefined) {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: `No physical device ${udid} is visible. Call ios.devices() to list them.`,
        });
      }
      if (!device.paired) {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: `${device.name || udid} is not ready: pair it with this Mac, unlock it, and enable Developer Mode.`,
        });
      }
      if (!device.connected) yield* tryPool(() => devicectl.ensureReachable(udid, signal));
      signal?.throwIfAborted();
      const lease = yield* Effect.uninterruptible(
        Effect.tap(
          tryPool(() =>
            store.leasePhone(udid, {
              leaseId: crypto.randomUUID(),
              owner,
              serverId,
              label: label ?? null,
              now: now(),
            }),
          ),
          (row) =>
            Effect.sync(() => {
              minted = row;
            }),
        ),
      );
      if (lease !== undefined) {
        return yield* tryPool(() => view(lease));
      }
      signal?.throwIfAborted();
      const held = (yield* tryPool(() => store.allLeases())).find((candidate) => candidate.udid === udid);
      signal?.throwIfAborted();
      if (held !== undefined && held.owner_root === owner) return yield* tryPool(() => view(held));
      throw new IosError({ code: 'IOS_POOL_BUSY', reason: `${device.name || udid} is held by another session.` });
    });
    return invokeIos(options.invocation, program, signal).catch(async (error: unknown) => {
      if (minted) await discardAcquisition(minted);
      throw error;
    });
  }

  const snapshot = () =>
    Effect.map(
      tryPool(() => store.allLeases()),
      (rows) => new Map(rows.map((row) => [row.udid, row])),
    );
  const status = Effect.fnUntraced(function* (leases: ReadonlyMap<string, LeaseRow>, owner?: string) {
    const servers = yield* tryPool(() => store.listServers());
    return {
      supported,
      deviceSet: simctl.deviceSet,
      maxBooted: config.maxBooted,
      effectiveMaxBooted: yield* tryPool(() => store.effectiveCap(config.maxBooted)),
      maxDevices: config.maxDevices,
      booted: yield* tryPool(() => store.bootedCount()),
      queueDepth: yield* tryPool(() => store.queueDepth(now())),
      devices: (yield* tryPool(() => store.listDevices())).map((device) => {
        const lease = leases.get(device.udid);
        const mine = lease !== undefined && lease.owner_root === owner;
        return {
          udid: device.udid,
          name: device.name,
          state: device.state,
          ...simulatorNames(catalog, device.device_type, device.runtime),
          dirty: device.dirty === 1,
          leased: lease !== undefined,
          ...(mine ? { leaseId: lease.lease_id } : {}),
          ...(lease?.label ? { label: lease.label } : {}),
        };
      }),
      servers: yield* Effect.forEach(
        servers,
        (server) =>
          tryPool(async () => ({
            pid: server.pid,
            self: server.server_id === serverId,
            alive: server.server_id === serverId || (await isServerAlive(server.pid, server.started_at)),
            heartbeatAgeSeconds: Math.round((now() - server.heartbeat_at) / 1000),
          })),
        { concurrency: 4 },
      ),
    };
  });
  const phones = Effect.fnUntraced(function* (leases: ReadonlyMap<string, LeaseRow>, owner?: string) {
    return (yield* tryPool((signal) => {
      requireSupported();
      return requireDevicectl().listDevices(signal);
    })).map((device) => {
      const lease = leases.get(device.udid);
      return {
        ...device,
        availability: availability[device.udid] ?? 'available',
        leased: lease !== undefined,
        ...(lease !== undefined && lease.owner_root === owner ? { leaseId: lease.lease_id } : {}),
      };
    });
  });
  return {
    simctl,
    helper: options.helper,
    devicectl: options.devicectl,
    ...(options.deviceRunner === undefined ? {} : { deviceRunner: options.deviceRunner }),
    ...(options.recorder === undefined ? {} : { recorder: options.recorder }),
    async suppressSensitiveCapture(udid) {
      await store.suppressCapture(udid);
      await options.recorder?.stop(udid);
    },
    async assertCaptureAllowed(udid) {
      if (await store.isCaptureSuppressed(udid)) {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: 'Capture and observation are suppressed after sensitive input.',
        });
      }
    },
    async start() {
      if (!supported) return;
      await store.registerServer({
        server_id: serverId,
        pid: probe.pid,
        started_at: (await probe.startedAt(probe.pid)) ?? '',
        heartbeat_at: now(),
        max_booted: config.maxBooted,
      });
      ready = tick();
      const pass = Effect.promise(tick).pipe(Effect.uninterruptible);
      const interval = options.janitorMs ?? JANITOR_INTERVAL_MS;
      scheduled = options.invocation.runExit(Effect.delay(Effect.repeat(pass, Schedule.spaced(interval)), interval), {
        signal: janitor.signal,
      });
    },
    status: (owner) =>
      invokeIos(
        options.invocation,
        Effect.flatMap(snapshot(), (leases) => status(leases, owner)),
      ),
    inventory: (owner) =>
      Effect.flatMap(snapshot(), (leases) =>
        Effect.all({ status: status(leases, owner), phones: phones(leases, owner) }, { concurrency: 2 }),
      ),
    acquire: (owner, settings) => track(acquisitions, acquire(owner, settings)),
    devices: (owner) =>
      invokeIos(
        options.invocation,
        Effect.flatMap(snapshot(), (leases) => phones(leases, owner)),
      ),
    acquireDevice: (owner, udid, label, signal) => track(acquisitions, acquireDevice(owner, udid, label, signal)),
    async resolveLease(owner, leaseId) {
      const lease = await resolveLease(owner, leaseId);
      await store.touchLease(lease.lease_id, now());
      return view(lease);
    },
    withLease: (owner, leaseId, work) =>
      queueLease(owner, leaseId, async (lease) => {
        await store.touchLease(lease.lease_id, now());
        return work(await view(lease));
      }),
    async leases(owner) {
      return invokeIos(
        options.invocation,
        Effect.flatMap(
          tryPool(() => store.leasesOf(owner)),
          (leases) => Effect.forEach(leases, (lease) => tryPool(() => view(lease)), { concurrency: 4 }),
        ),
      );
    },
    release,
    releaseAll: (owner) => track(operations, releaseAll(owner)),
    recordInstalled: (udid, bundleId) => store.recordInstalled(udid, bundleId),
    forgetInstalled: (udid, bundleId) => store.forgetInstalled(udid, bundleId),
    tick,
    dispose() {
      return (disposing ??= shutdown());
    },
  };

  async function shutdown() {
    stopped = true;
    janitor.abort();
    wake();
    await Promise.allSettled([...acquisitions, ...operations]);
    await scheduled;
    await ticking;
    await runCleanups(
      [
        () => options.recorder?.dispose(),
        () => options.helper?.dispose(),
        () => options.deviceRunner?.dispose(),
        () => options.devicectl?.dispose(),
        async () => {
          if (!supported) return;
          await store.reapServer(serverId);
          // The last Po server out shuts the pool down, so no simulator keeps its memory with nobody to use it.
          if ((await store.listServers()).length === 0) {
            await simctl.shutdownAll().catch((error: unknown) => notice(`shutdown failed: ${errorMessage(error)}`));
          }
        },
      ],
      'iOS pool shutdown failed.',
    );
  }
}

function tryPool<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new DevicePoolFailure({ cause }) });
}
