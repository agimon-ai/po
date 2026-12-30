import { Effect, Exit, Scope } from 'effect';
import type { Browser, BrowserContext, Page } from 'playwright';

import type { BrowseOptions } from '../types/index.js';
import { getCurrentOwnerId } from '../utils/ownerContext.js';
import { makeBrowserCapacity } from './BrowserCapacity.js';

type Capacity = Extract<BrowseOptions['browserCapacity'], { acquire: unknown }>;

/** Minimal process handle required to track spawn/exit/error lifecycle without importing `node:child_process`. */
export interface SpawnedProcess {
  readonly pid?: number | undefined;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: () => void): unknown;
}

/** Construct once per standalone runtime. Mounted callers inject a borrow, not a pool. */
export function processCapacity(options: BrowseOptions): Capacity | undefined {
  const config = options.browserCapacity;
  if (config && 'acquire' in config) return config;
  if (!config && !options.effectExecution) return undefined;
  const ledger = Effect.runSync(makeBrowserCapacity(config));
  const remaining = { context: 32, page: 64 };
  return {
    reserve(kind) {
      if (!remaining[kind]) throw new Error(`Browser ${kind} capacity exhausted.`);
      remaining[kind]--;
      let held = true;
      return () => {
        if (held) remaining[kind]++;
        held = false;
      };
    },
    async acquire(signal) {
      const scope = Scope.makeUnsafe();
      const release = () => Effect.runSync(Scope.close(scope, Exit.void));
      try {
        await Effect.runPromise(
          Effect.provideService(
            ledger.acquire({ ownerId: getCurrentOwnerId() ?? 'standalone', signal }),
            Scope.Scope,
            scope,
          ),
        );
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

/** Lets a shutdown cancel queued launches without releasing a process that is still alive. */
export class BrowserProcessAdmission {
  private lifetime = new AbortController();
  constructor(private readonly capacity: Capacity) {}

  /** Reserve before invoking Playwright and hold through actual close, even during shutdown. */
  async open<A extends BrowserContext | Page>(kind: 'context' | 'page', create: () => Promise<A>): Promise<A> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    const release = this.capacity.reserve?.(kind);
    let resource: A;
    try {
      resource = await create();
    } catch (error) {
      release?.();
      throw error;
    }
    if (release) {
      if (resource.isClosed()) release();
      else {
        const closable: { once(event: 'close', listener: () => void): unknown } = resource;
        closable.once('close', release);
      }
    }
    if (signal.aborted) {
      await resource.close();
      signal.throwIfAborted();
    }
    return resource;
  }

  stop(): void {
    this.lifetime.abort();
  }
  reopen(): void {
    this.lifetime = new AbortController();
  }

  private async reserve(): Promise<Awaited<ReturnType<Capacity['acquire']>>> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    const release = await this.capacity.acquire(signal);
    let returned = false;
    const once = () => {
      if (returned) return;
      returned = true;
      release();
    };
    if (signal.aborted) {
      once();
      signal.throwIfAborted();
    }
    return Object.assign(once, { launched: release.launched });
  }

  async launch<A extends Browser | BrowserContext>(launch: () => Promise<A>): Promise<A> {
    const { signal } = this.lifetime;
    const release = await this.reserve();
    let resource: A;
    try {
      signal.throwIfAborted();
      resource = await launch();
    } catch (error) {
      release();
      throw error;
    }
    // A failed close retains its slot until the actual termination event.
    if ('isConnected' in resource) {
      resource.once('disconnected', release);
      if (!resource.isConnected()) release();
    } else {
      resource.once('close', release);
      if (resource.isClosed()) release();
    }
    release.launched?.();
    if (signal.aborted) {
      await resource.close();
      signal.throwIfAborted();
    }
    return resource;
  }

  async reserveSpawn(): Promise<<A extends SpawnedProcess>(spawn: () => A) => A> {
    const { signal } = this.lifetime;
    const release = await this.reserve();
    // Spawn and attach listeners in the caller's turn, before a nextTick spawn failure.
    let used = false;
    return (spawn) => {
      if (used) throw new Error('Browser reservation already used.');
      used = true;
      try {
        signal.throwIfAborted();
        const child = spawn();
        child.once('exit', release);
        if (release.launched) child.once('spawn', release.launched);
        child.once('error', () => {
          if (child.pid === undefined) release();
        });
        return child;
      } catch (error) {
        release();
        throw error;
      }
    };
  }
}
