import { Effect } from 'effect';

import { type RemoteRunEffect, type RemoteTimer, standaloneRunEffect, standaloneTimer } from '../remoteJobs';

/**
 * Which loopback address a local dev server is actually listening on.
 *
 * Vite binds `localhost`, which on a machine with IPv6 resolves to `::1` and
 * nothing answers on `127.0.0.1`. Other servers do the opposite. Dialling the
 * wrong one is an immediate ECONNREFUSED, which looks to the developer like
 * the proxy is broken rather than like an address-family mismatch.
 *
 * This is deliberately not a resolver. The candidates are two hard-coded
 * loopback literals and the only input is a port number, so there is no
 * hostname to poison and no DNS-rebinding window: the answer can only ever be
 * this machine.
 */

/** IPv4 first: it is what a developer types, so preferring it keeps logs recognizable. */
const CANDIDATES = ['127.0.0.1', '::1'] as const;
const PROBE_TIMEOUT_MS = 400;

export type LoopbackAddress = (typeof CANDIDATES)[number];
/** Promise-based TCP probe returning true when `host:port` accepts a connection before `signal` aborts. */
export type LoopbackProbe = (host: LoopbackAddress, port: number, signal: AbortSignal) => Promise<boolean>;
export type LoopbackRunEffect = RemoteRunEffect;

interface LoopbackAddressCache {
  get(port: number): LoopbackAddress | undefined;
  set(port: number, address: LoopbackAddress): void;
  delete(port: number): void;
  clear(): void;
}

function createLoopbackAddressCache(): LoopbackAddressCache {
  const entries = new Map<number, LoopbackAddress>();
  return {
    get: (port) => entries.get(port),
    set: (port, address) => {
      entries.set(port, address);
    },
    delete: (port) => {
      entries.delete(port);
    },
    clear: () => {
      entries.clear();
    },
  };
}

/** Remembered per port so a page of eighty assets probes once, not eighty times. */
const defaultLoopbackCache = createLoopbackAddressCache();

function acceptsEffect(
  host: LoopbackAddress,
  port: number,
  probe: LoopbackProbe,
  timer: RemoteTimer,
): Effect.Effect<boolean> {
  return Effect.suspend(() => {
    const controller = new AbortController();
    const probeWork = Effect.tryPromise({
      try: () => probe(host, port, controller.signal),
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    const timeoutWork = Effect.callback<boolean>((resume) => {
      const cancelTimer = timer(() => {
        controller.abort();
        resume(Effect.succeed(false));
      }, PROBE_TIMEOUT_MS);
      return Effect.sync(() => cancelTimer());
    });
    return Effect.raceFirst(probeWork, timeoutWork).pipe(Effect.ensuring(Effect.sync(() => controller.abort())));
  });
}

export function loopbackForEffect(
  port: number,
  probe?: LoopbackProbe,
  timer: RemoteTimer = standaloneTimer,
): Effect.Effect<LoopbackAddress> {
  return Effect.gen(function* () {
    if (probe === undefined) return CANDIDATES[0];
    const remembered = defaultLoopbackCache.get(port);
    if (remembered !== undefined && (yield* acceptsEffect(remembered, port, probe, timer))) return remembered;
    for (const candidate of CANDIDATES) {
      if (yield* acceptsEffect(candidate, port, probe, timer)) {
        defaultLoopbackCache.set(port, candidate);
        return candidate;
      }
    }
    defaultLoopbackCache.delete(port);
    return CANDIDATES[0];
  });
}

/**
 * The loopback address answering on this port, preferring a remembered one.
 *
 * Falls back to IPv4 when neither answers, so the caller's own connection
 * produces the real ECONNREFUSED and its message, rather than this probe
 * inventing a different error for the same condition.
 */
export function loopbackFor(
  port: number,
  probe?: LoopbackProbe,
  timer: RemoteTimer = standaloneTimer,
  runEffect: LoopbackRunEffect = standaloneRunEffect,
): Promise<LoopbackAddress> {
  return runEffect(loopbackForEffect(port, probe, timer));
}

/** Test seam. */
export function forgetLoopbackAddresses(): void {
  defaultLoopbackCache.clear();
}
