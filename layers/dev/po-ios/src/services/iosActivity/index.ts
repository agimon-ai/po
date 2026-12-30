import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import { Cache, Cause, Effect, Exit } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64 } from 'effect/encoding';

import { SCREENSHOT_MAX_PIXELS } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import { iosLifecycles, type IosActivityPayload, type IosDeviceView, type IosFrameReply } from '../../types/iosUi';
import { invokeIos } from '../iosInvocation';
import type { IosActivityOptions, IosActivityRuntime } from './type';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const lifecycleOf = (state: string) => {
  const normalized = state.toLowerCase().replaceAll(' ', '_');
  return iosLifecycles.find((lifecycle) => lifecycle === normalized) ?? 'unknown';
};

/** Reads only the root session's leases. Frame files are private scratch, never artifacts. */
export function createIosActivity(options: IosActivityOptions): IosActivityRuntime {
  const aborter = new AbortController();
  // Cache interruption requests cancellation, but native work may still own a scratch file.
  const pending = new Set<Promise<unknown>>();
  type Capture =
    | Exclude<IosFrameReply, { state: 'ok' }>
    | { bytes: Uint8Array; pool: NonNullable<ReturnType<IosActivityOptions['pool']>> };
  const capture = async (leaseId: string, signal: AbortSignal): Promise<Capture> => {
    const pool = options.pool();
    if (!pool || aborter.signal.aborted) return { state: 'released' };
    const activeSignal = AbortSignal.any([aborter.signal, signal]);
    try {
      return await pool.withLease<Capture>(options.owner, leaseId, async (lease) => {
        activeSignal.throwIfAborted();
        await pool.assertCaptureAllowed?.(lease.udid);
        if (lease.kind !== 'simulator') {
          return {
            state: 'capture-unavailable',
            message: 'Physical iPhone screen capture is not available on this host.',
          };
        }
        const files = await options.files();
        if (!files) return { state: 'capture-unavailable', message: 'This host has no private session frame storage.' };
        const filePath = options.path.join(files.directory, `frame-${crypto.randomUUID()}.png`);
        let bytes: Uint8Array;
        try {
          await pool.simctl.screenshot(lease.udid, filePath, SCREENSHOT_MAX_PIXELS, activeSignal);
          activeSignal.throwIfAborted();
          bytes = await files.read(filePath, MAX_FRAME_BYTES);
          if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) throw new Error('Invalid frame image.');
        } finally {
          await files.remove(filePath);
        }
        activeSignal.throwIfAborted();
        if (options.pool() !== pool) return { state: 'released' };
        return { bytes, pool };
      });
    } catch (error) {
      if (aborter.signal.aborted || activeSignal.aborted) return { state: 'released' };
      if (error instanceof IosError && ['IOS_NO_LEASE', 'IOS_LEASE_LOST'].includes(error.code))
        return { state: 'released' };
      return { state: 'error', message: 'Po could not capture this simulator screen.' };
    }
  };
  const lookup = (leaseId: string) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise((signal) => {
        const work = capture(leaseId, signal);
        pending.add(work);
        return work.finally(() => pending.delete(work));
      });
      if (!('bytes' in result)) return result;
      const { bytes, pool } = result;
      const hash = yield* options.digest.digestHex(Digest.sha256, bytes);
      if (options.pool() !== pool) return { state: 'released' } as const;
      const lease = yield* Effect.result(
        Effect.tryPromise({
          try: () => pool.resolveLease(options.owner, leaseId),
          catch: (cause) => new Cause.UnknownError(cause),
        }),
      );
      if (options.pool() !== pool) return { state: 'released' } as const;
      if (lease._tag === 'Failure') {
        if (
          lease.failure.cause instanceof IosError &&
          ['IOS_NO_LEASE', 'IOS_LEASE_LOST'].includes(lease.failure.cause.code)
        )
          return { state: 'released' } as const;
        return yield* lease.failure;
      }
      let encoded: string | undefined;
      return {
        state: 'ok',
        get src() {
          return (encoded ??= 'data:image/png;base64,' + Base64.encode(bytes));
        },
        hash,
        capturedAt: Date.now(),
      } as const;
    });
  const frames = Effect.runSync(Cache.make({ capacity: 16, timeToLive: 0, lookup: lookup }));
  return {
    retirement: aborter.signal,
    async read(caller): Promise<IosActivityPayload> {
      if (aborter.signal.aborted) return { supported: false, devices: [] };
      const pool = options.pool();
      if (!pool || aborter.signal.aborted)
        return { supported: false, devices: [], error: 'The iOS pool is not running on this host.' };
      const signal = caller ? AbortSignal.any([caller, aborter.signal]) : aborter.signal;
      const inventory =
        pool.inventory?.(options.owner) ??
        Effect.all(
          {
            status: Effect.tryPromise({
              try: () => pool.status(options.owner),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            phones: Effect.tryPromise({
              try: () => pool.devices(options.owner),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
          },
          { concurrency: 2 },
        );
      const [{ status, phones }, build] = await invokeIos(
        options.invocation,
        Effect.all(
          [
            inventory,
            options.latestBuild
              ? Effect.tryPromise({ try: options.latestBuild, catch: (cause) => new Cause.UnknownError(cause) })
              : Effect.undefined,
          ],
          {
            concurrency: options.latestBuild ? 2 : 1,
          },
        ),
        signal,
      );
      if (aborter.signal.aborted || options.pool() !== pool) return { supported: false, devices: [] };
      const devices: IosDeviceView[] = status.devices.map((device) => ({
        id: device.udid,
        name: device.label ?? device.name,
        kind: 'simulator',
        detail: device.state,
        ...(device.deviceType ? { model: device.deviceType } : {}),
        ...(device.runtime ? { runtime: device.runtime } : {}),
        lifecycle: lifecycleOf(device.state),
        state: device.leaseId ? 'owned' : device.leased ? 'other-session' : 'available',
        ...(device.leaseId ? { leaseId: device.leaseId } : {}),
        capture: 'available',
      }));
      devices.push(
        ...phones.map((phone): IosDeviceView => ({
          id: phone.udid,
          name: phone.name,
          kind: 'device',
          detail: `${phone.model} · ${phone.osVersion}`,
          ...(phone.model ? { model: phone.model } : {}),
          ...(phone.osVersion ? { runtime: `${phone.platform || 'iOS'} ${phone.osVersion}` } : {}),
          state: phone.leaseId
            ? 'owned'
            : phone.leased
              ? 'other-session'
              : phone.connected
                ? 'available'
                : 'disconnected',
          ...(phone.leaseId ? { leaseId: phone.leaseId } : {}),
          capture: 'unsupported',
        })),
      );
      return { supported: status.supported, devices, ...(build ? { build } : {}) };
    },
    async frame(leaseId, since, caller) {
      const signal = caller ? AbortSignal.any([caller, aborter.signal]) : aborter.signal;
      if (signal.aborted) return { state: 'released' };
      try {
        const exit = await options.invocation.runExit(Cache.get(frames, leaseId), { signal });
        if (Exit.hasInterrupts(exit)) return { state: 'released' };
        if (Exit.isFailure(exit)) {
          // Generation retirement aborts before ui.dispose() runs; treat typed reloading as released.
          const failure = Cause.squash(exit.cause);
          if (isReloading(failure)) return { state: 'released' };
          return { state: 'error', message: 'Po could not capture this simulator screen.' };
        }
        const reply = exit.value;
        if (signal.aborted) return { state: 'released' };
        return reply.state === 'ok' && reply.hash === since
          ? { state: 'unchanged', hash: reply.hash, capturedAt: reply.capturedAt }
          : reply.state === 'ok'
            ? { ...reply }
            : reply;
      } catch {
        return signal.aborted
          ? { state: 'released' }
          : { state: 'error', message: 'Po could not capture this simulator screen.' };
      }
    },
    async dispose() {
      aborter.abort();
      await Promise.allSettled(pending);
    },
  };
}
