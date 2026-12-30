import {
  createCloudAccount,
  type CloudAccount,
  type CloudAccountStore,
  type CloudSignInStart,
} from '@agimon-ai/po-identity/desktopAccount';
import { Effect } from 'effect';

import type { BrowserAccount, BrowserAccountOptions } from '../types/browserAccount';

function memoryStore(): CloudAccountStore {
  let value: string | undefined;
  return {
    load: async () => value,
    save: async (next) => {
      value = next;
    },
    clear: async () => {
      value = undefined;
    },
  };
}

export const DEFAULT_HOST_INVENTORY_CONCURRENCY = 8;
export const DEFAULT_HOST_INVENTORY_TIMEOUT_MS = 5_000;

export interface HostInventoryTarget {
  origin: URL | string;
  headers: Record<string, string>;
}

export interface HostInventorySnapshot {
  networkId: string | null;
  hostId: string;
  webPlugins: Record<string, { packageName: string; pluginId: string; fingerprint: string }[]>;
}

export interface FetchHostInventoriesOptions {
  /** Maximum number of concurrent inventory requests (default 8). */
  concurrency?: number;
  /** Per-request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Optional caller abort signal cancelling queued and in-flight requests. */
  signal?: AbortSignal;
  /** Optional fetch implementation for testing or custom dispatch. */
  fetch?: typeof fetch;
}

function resolvePositiveInt(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
  return resolved;
}

/** Fetches `/api/web-plugin-inventory` across targets with bounded concurrency and failed-body cancellation. */
export async function fetchHostInventories(
  targets: readonly HostInventoryTarget[],
  options: FetchHostInventoriesOptions = {},
): Promise<(HostInventorySnapshot | undefined)[]> {
  if (targets.length === 0) return [];
  const concurrency = Math.min(
    resolvePositiveInt(options.concurrency, DEFAULT_HOST_INVENTORY_CONCURRENCY, 'concurrency'),
    targets.length,
  );
  const timeoutMs = resolvePositiveInt(options.timeoutMs, DEFAULT_HOST_INVENTORY_TIMEOUT_MS, 'timeoutMs');
  const request = options.fetch ?? fetch;
  const results: (HostInventorySnapshot | undefined)[] = targets.map(() => undefined);
  let nextIndex = 0;

  const fetchOne = async (target: HostInventoryTarget): Promise<HostInventorySnapshot | undefined> => {
    if (options.signal?.aborted) return undefined;
    let response: Response | undefined;
    let parsed = false;
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]);
      response = await request(new URL('/api/web-plugin-inventory', target.origin), {
        headers: target.headers,
        redirect: 'error',
        signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const data = (await response.json()) as HostInventorySnapshot;
      parsed = true;
      return data;
    } catch {
      if (response && !parsed && !response.bodyUsed) {
        await response.body?.cancel().catch(() => undefined);
      }
      // An unavailable or unauthenticated host has no admitted inventory.
      return undefined;
    }
  };

  const worker = async (): Promise<void> => {
    while (nextIndex < targets.length) {
      if (options.signal?.aborted) return;
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fetchOne(targets[index]!);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/** Reuses device authorization for local po-web account ownership with optional durable storage. */
export function createBrowserAccount(options: BrowserAccountOptions): BrowserAccount {
  const request = options.fetch ?? fetch;
  const fresh = (): CloudAccount =>
    createCloudAccount({
      issuer: () => options.issuer,
      // Default to process memory when no durable store is supplied.
      store: options.store ?? memoryStore(),
      // The local browser opens the validated URL returned by begin, not the server's browser.
      openBrowser: async () => undefined,
      onChanged: options.onChanged,
      runEffect: (effect, runOptions) => Effect.runPromise(effect, runOptions),
      fetch: (input, init) =>
        request(input, {
          ...init,
          signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(init?.signal ? [init.signal] : [])]),
        }),
    });
  let account = fresh();
  let starting: CloudAccount | undefined;
  let pending: CloudSignInStart | undefined;
  let error: string | undefined;
  let closed = false;
  const available = (): void => {
    if (closed) throw new Error('This account connection is closed.');
  };
  const reset = async (signOutPrevious: boolean): Promise<void> => {
    const previous = account;
    account = fresh();
    starting = undefined;
    pending = undefined;
    error = undefined;
    await previous.cancelSignIn();
    if (signOutPrevious) await previous.signOut();
  };
  return {
    async begin() {
      available();
      if (starting || pending) throw new Error('A sign-in is already pending.');
      const selected = account;
      starting = selected;
      error = undefined;
      try {
        const start = await selected.signIn();
        if (closed || selected !== account) {
          await selected.cancelSignIn();
          throw new Error('Sign-in was cancelled.');
        }
        pending = { ...start };
        void selected.waitForSignIn().then(
          async (completed) => {
            if (selected === account && !closed) {
              pending = undefined;
              options.onChanged?.();
            } else {
              // Attempt-bound sign-out so a raced callback on a shared store never clobbers a newer login.
              await selected.signOut(completed.target).catch((signOutError: unknown) => {
                if (options.onError) options.onError(signOutError);
                else error = signOutError instanceof Error ? signOutError.message : String(signOutError);
              });
            }
          },
          () => {
            if (selected !== account || closed) return;
            pending = undefined;
            error = 'Sign-in did not finish. Try again.';
            options.onChanged?.();
          },
        );
        return { ...start };
      } finally {
        if (starting === selected) starting = undefined;
      }
    },
    async state() {
      available();
      const selected = account;
      const status = await selected.status();
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return { account: status, ...(pending ? { pending: { ...pending } } : {}), ...(error ? { error } : {}) };
    },
    async restore() {
      available();
      const selected = account;
      const status = await selected.restore();
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return status;
    },
    async cancel() {
      available();
      if (starting || pending) {
        // On a shared durable store, cancel only aborts the pending attempt without signing out another record.
        await reset(!options.store);
      }
    },
    async signOut() {
      available();
      await reset(true);
    },
    async listOrgPlugins(signal) {
      available();
      const selected = account;
      const result = await selected.listOrgPlugins(signal);
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return result;
    },
    async uploadPersonalPlugin(archive, kind, format, signal) {
      available();
      const selected = account;
      const result = await selected.uploadPersonalPlugin(archive, kind, format, signal);
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return result;
    },
    async downloadOrgPlugin(origin, pin, signal) {
      available();
      const selected = account;
      const result = await selected.downloadOrgPlugin(origin, pin, signal);
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return result;
    },
    async enrollmentRequest(...args) {
      available();
      const selected = account;
      if (!selected.enrollmentRequest) throw new Error('Enrollment unavailable.');
      const result = await selected.enrollmentRequest(...args);
      if (closed || selected !== account) throw new Error('Account changed.');
      return result;
    },
    async pairingProof(input) {
      available();
      const selected = account;
      const proof = await selected.pairingProof(input);
      if (closed || selected !== account) throw new Error('Account changed while pairing. Try again.');
      return proof;
    },
    async team(input) {
      available();
      const selected = account;
      const result = await selected.team(input);
      if (closed || selected !== account) throw new Error('Account changed. Try again.');
      return result;
    },
    async close(closeOptions) {
      if (closed) return;
      closed = true;
      const preserveCredential = Boolean(closeOptions?.preserveCredential && options.store);
      await reset(!preserveCredential);
    },
  };
}
