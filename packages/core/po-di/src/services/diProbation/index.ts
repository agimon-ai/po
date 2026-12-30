export interface DiProbationKey {
  readonly scopeId: string;
  readonly nodeKey: string;
  readonly generationId: number;
  /** Optional incarnation token preventing cross-attribution across mounts that share a numeric generation. */
  readonly incarnation?: symbol;
}
export interface DiBuildRecipe {
  readonly effectiveBuildIdentity: string;
  readonly packageName?: string;
  readonly snapshotHash?: string;
}
export type DiInvocationKind = 'success' | 'failure' | 'defect';
/** Outcomes excluded from probation failure/defect attribution and from starting probation. */
export type DiExcludedInvocationKind = 'cancelled' | 'withdrawn' | 'admission_refused';
export type DiProbationEvent = DiInvocationKind | DiExcludedInvocationKind | 'tick';
export type DiProbationStatus = 'watching' | 'confirmed' | 'tripped';

export const DI_EXCLUDED_INVOCATION_KINDS: ReadonlySet<string> = new Set<DiExcludedInvocationKind>([
  'cancelled',
  'withdrawn',
  'admission_refused',
]);

export function isDiExcludedInvocation(kind: string): kind is DiExcludedInvocationKind {
  return DI_EXCLUDED_INVOCATION_KINDS.has(kind);
}

export const DI_DEFAULT_PROBATION = Object.freeze({
  windowMs: 60000,
  graduateAfter: 20,
  defectThreshold: 1,
  consecutiveFailures: 3,
  failureRate: 0.5,
  minimumCalls: 10,
});
export type DiProbationOptions = { readonly [K in keyof typeof DI_DEFAULT_PROBATION]: number };

function matchesKey(expected: DiProbationKey, actual: DiProbationKey): boolean {
  if (
    actual.scopeId !== expected.scopeId ||
    actual.nodeKey !== expected.nodeKey ||
    actual.generationId !== expected.generationId
  ) {
    return false;
  }
  if (expected.incarnation !== undefined || actual.incarnation !== undefined) {
    return actual.incarnation === expected.incarnation;
  }
  return true;
}

/** One watch per generation. Only the committed node exposes its watch to attribution. */
export class DiProbation {
  #successes = 0;
  #defects = 0;
  #failures = 0;
  #consecutive = 0;
  #excluded = 0;
  #status: DiProbationStatus = 'watching';
  constructor(
    readonly key: DiProbationKey,
    readonly recipe: DiBuildRecipe,
    private startedAt?: number,
    private readonly options: DiProbationOptions = DI_DEFAULT_PROBATION,
  ) {}

  get counts() {
    return {
      defects: this.#defects,
      consecutive: this.#consecutive,
      calls: this.#failures + this.#successes,
      failures: this.#failures,
    };
  }

  /** Number of excluded events (cancelled, withdrawn, admission_refused) ignored by this watch. */
  get excluded() {
    return this.#excluded;
  }

  /** True once qualifying execution evidence or an explicit start() has begun the probation window. */
  get started() {
    return this.startedAt !== undefined;
  }

  get status(): DiProbationStatus {
    return this.#status;
  }

  matches(key: DiProbationKey): boolean {
    return matchesKey(this.key, key);
  }

  start(now: number) {
    this.startedAt ??= now;
  }

  confirm() {
    if (this.#status === 'watching') this.#status = 'confirmed';
  }

  record(key: DiProbationKey, kind: DiProbationEvent, now: number): DiProbationStatus | 'ignored' {
    if (this.#status !== 'watching' || !matchesKey(this.key, key)) return 'ignored';
    if (isDiExcludedInvocation(kind)) {
      this.#excluded++;
      return 'ignored';
    }
    if (kind === 'tick') {
      // Never start probation or graduate a dormant generation on wall-clock ticks alone.
      if (this.startedAt === undefined) return 'watching';
      if (now - this.startedAt >= this.options.windowMs) return (this.#status = 'confirmed');
      return 'watching';
    }
    this.startedAt ??= now;
    if (now - this.startedAt >= this.options.windowMs) return (this.#status = 'confirmed');
    if (kind === 'success') {
      this.#consecutive = 0;
      if (++this.#successes >= this.options.graduateAfter) return (this.#status = 'confirmed');
    } else if (kind === 'failure') {
      this.#failures++;
      const calls = this.#failures + this.#successes;
      if (
        ++this.#consecutive >= this.options.consecutiveFailures ||
        (calls >= this.options.minimumCalls && this.#failures / calls > this.options.failureRate)
      )
        return (this.#status = 'tripped');
    } else if (kind === 'defect' && ++this.#defects >= this.options.defectThreshold) {
      return (this.#status = 'tripped');
    }
    return 'watching';
  }

  static uniqueMatch(
    live: Iterable<DiProbation>,
    packageName: string,
    snapshotHash: string,
  ): DiProbationKey | undefined {
    let match: DiProbationKey | undefined;
    for (const watch of live) {
      if (
        watch.status !== 'watching' ||
        watch.recipe.packageName !== packageName ||
        watch.recipe.snapshotHash !== snapshotHash
      )
        continue;
      if (match) return undefined;
      match = watch.key;
    }
    return match;
  }
}
