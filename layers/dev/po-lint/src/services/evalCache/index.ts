import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cache, Effect, Equal, Hash } from 'effect';

import type { ReviewFailure } from '../../dataTypes/reviewErrors';
import type { EvalResult, IEvalCache } from '../../types/vibeLint';
import { reviewIO, runReview } from '../reviewLimiter';

const MAX_ENTRIES = 200;

type Review = (signal: AbortSignal) => Promise<EvalResult>;

/** Compare only the digest, never the caller's completion closure or signal. */
class Chunk implements Equal.Equal {
  constructor(
    readonly digest: string,
    readonly review: Review,
  ) {}

  [Equal.symbol](other: unknown): boolean {
    return other instanceof Chunk && this.digest === other.digest;
  }

  [Hash.symbol](): number {
    return Hash.string(this.digest);
  }
}

// One lazy cache per generation. The synchronous LRU holds only validated successes.
function pendingChunks() {
  let cache: Cache.Cache<Chunk, EvalResult, ReviewFailure> | undefined;
  return Effect.gen(function* () {
    if (!cache) {
      const created = yield* Cache.make({
        capacity: MAX_ENTRIES,
        timeToLive: 0,
        lookup: (chunk: Chunk) => reviewIO(chunk.review),
      });
      cache ??= created;
    }
    return cache;
  });
}

/** One cache per session. Effect interrupts a lookup only when its last waiter leaves. */
export class EvalCache implements IEvalCache {
  private readonly cache = new Map<string, EvalResult>();
  private readonly pending = new Set<Promise<EvalResult>>();
  private inflight = pendingChunks();
  private generation = new AbortController();

  static async computeKey(fileContents: string[], ruleFingerprints: string[], identity?: string): Promise<string> {
    // JSON framing prevents ambiguous concatenation of file contents or rule lists.
    const encoded = new TextEncoder().encode(JSON.stringify(['po-eval-v1', fileContents, ruleFingerprints, identity]));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  get signal(): AbortSignal {
    return this.generation.signal;
  }

  async lookup(
    key: string,
    review: Review,
    signal: AbortSignal,
    invocation?: typeof PoInvocation.Service,
  ): Promise<EvalResult> {
    return runReview(this.lookupEffect(key, review), invocation, signal);
  }

  lookupEffect(key: string, review: Review) {
    const currentChunks = () => this.inflight;
    return Effect.gen({ self: this }, function* () {
      const cached = this.get(key);
      if (cached) return cached;
      const generation = this.signal;
      const chunk = new Chunk(key, async (interrupt) => {
        const owner = AbortSignal.any([generation, interrupt]);
        owner.throwIfAborted();
        const job = review(owner);
        this.pending.add(job);
        try {
          const result = await job;
          owner.throwIfAborted();
          this.set(key, result);
          return result;
        } finally {
          this.pending.delete(job);
        }
      });
      const cache = yield* currentChunks();
      return structuredClone(yield* Cache.get(cache, chunk));
    });
  }

  get(key: string): EvalResult | undefined {
    const value = this.cache.get(key);
    if (!value) return undefined;
    this.cache.delete(key);
    this.cache.set(key, value);
    return structuredClone(value);
  }

  set(key: string, result: EvalResult): void {
    if (result.degraded) return;
    this.cache.delete(key);
    this.cache.set(key, structuredClone(result));
    if (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  clear(): void {
    const previous = this.generation;
    if (!previous.signal.aborted) this.generation = new AbortController();
    this.inflight = pendingChunks();
    this.cache.clear();
    previous.abort(new Error('Review cache invalidated.'));
  }

  async close(): Promise<void> {
    this.generation.abort(new Error('Review cache closed.'));
    this.cache.clear();
    await this.join();
  }

  async join(): Promise<void> {
    await Promise.allSettled(this.pending);
  }

  get size(): number {
    return this.cache.size;
  }
}
