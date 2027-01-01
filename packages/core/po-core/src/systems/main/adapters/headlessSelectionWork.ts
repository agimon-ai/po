import type { PoHeadlessRefreshAxis, PoHeadlessSelection } from '../../../exports/headless';
import { generationContext } from '../../../server/generationGate';
import { HeadlessHostState } from './headlessHostState';
import { RETIRED_STATE_KEY, RETIRED_STATE_KEY_MESSAGE } from './headlessHostSupport';
import { selectionTiming } from './headlessSelectionTelemetry';

type SelectionWork =
  | { kind: 'selection'; patch: Partial<PoHeadlessSelection>; refreshed: readonly PoHeadlessRefreshAxis[] }
  | { kind: 'contributions'; slots: Set<string>; count: number; repeat: number };

export interface SelectionPass {
  revision: number;
  requested: PoHeadlessSelection;
  refreshed: readonly PoHeadlessRefreshAxis[];
  contributionsOnly: boolean;
  restrictionsOnly: boolean;
  dirty: boolean;
  restrictionsDirty: boolean;
  timing: ReturnType<typeof selectionTiming>;
}

/** Explicit requests and batched contributions share one readiness and settlement boundary. */
export abstract class HeadlessSelectionWork extends HeadlessHostState {
  protected startupSignal?: AbortSignal;
  private readonly startupMutations = new Set<Promise<void>>();

  // A listener registration can start an automatic kernel flush before its queued pass.
  // Track the actual sink, not the kernel timeout or the listener's promise.
  protected defineAsyncSlot<T>(name: string, apply: (entries: readonly T[]) => Promise<void>): void {
    this.kernel.defineSlot<T>(name, (entries) => {
      if (this.disposed || this.startupSignal?.aborted) return;
      // Automatic kernel flushes can precede enqueue's selection pass and outlive the publisher's lease.
      const mutation = generationContext.run(undefined, () => apply(entries));
      if (!this.startupSignal) return mutation;
      this.startupMutations.add(mutation);
      return mutation.finally(() => {
        this.startupMutations.delete(mutation);
      });
    });
  }

  protected async drainStartupMutations(): Promise<void> {
    await Promise.allSettled(this.startupMutations);
  }

  protected assertSelectionLive(): void {
    this.startupSignal?.throwIfAborted();
    if (this.disposed) throw new Error('The headless host is disposed');
  }

  /** Listener-queued passes share the initial attempt. An aborted host cannot be reused. */
  private async startSelection(signal: AbortSignal, run: () => Promise<void>): Promise<void> {
    this.startupSignal = signal;
    const invalidate = (): void => {
      this.ready = false;
      this.applyingRevision = 0;
      this.activeSources.clear();
      this.syncDispatchReadiness();
    };
    signal.addEventListener('abort', invalidate, { once: true });
    try {
      await run();
      this.assertSelectionLive();
    } finally {
      signal.removeEventListener('abort', invalidate);
      if (signal.aborted) await this.drainStartupMutations();
      else this.startupSignal = undefined;
    }
  }

  protected abstract applySelection(pass: SelectionPass): Promise<void>;

  protected pendingBatch?: Extract<SelectionWork, { kind: 'contributions' }>;
  private runningBatch?: Extract<SelectionWork, { kind: 'contributions' }>;

  protected get reconcilingContributions(): boolean {
    return this.pendingBatch !== undefined || this.runningBatch !== undefined;
  }

  protected requestContributionReconcile(slot: string): void {
    // Pre-install registrations are covered by the first layer apply.
    if (
      this.startupSignal?.aborted ||
      this.disposed ||
      this.packageFailure ||
      (this.appliedRevision === 0 && !this.refreshing)
    )
      return;
    if (this.pendingBatch) {
      this.pendingBatch.slots.add(slot);
      this.pendingBatch.count++;
      return;
    }
    const batch = {
      kind: 'contributions' as const,
      slots: new Set([slot]),
      count: 1,
      repeat: this.runningBatch ? this.runningBatch.repeat + 1 : 0,
    };
    this.pendingBatch = batch;
    void this.enqueue(batch, this.requested).catch((error: unknown) => {
      if (!this.disposed && !this.startupSignal?.aborted && error !== this.failure)
        this.options.onError?.(error, 'apply');
    });
  }

  /**
   * Applies `patch` over the requested selection. `refresh` re-applies those axes as if they had
   * changed, for config edited on disk under an unchanged name, and tells selection listeners so.
   */
  async select(
    patch: Partial<PoHeadlessSelection>,
    options?: { readonly refresh?: readonly PoHeadlessRefreshAxis[]; readonly startupSignal?: AbortSignal },
  ): Promise<void> {
    if (this.packageFailure) throw this.packageFailure;
    const refreshed = options?.refresh ?? [];
    this.assertSelectionLive();
    if (patch.state !== undefined && Object.hasOwn(patch.state, RETIRED_STATE_KEY))
      throw new Error(RETIRED_STATE_KEY_MESSAGE);
    const retiredAxis = 'majorMode'; // retired-name
    if (Object.hasOwn(patch, retiredAxis)) {
      throw new Error('Unknown selection axis "majorMode". The axis was renamed to "preset".'); // retired-name
    }
    const requested = structuredClone({ ...this.requested, ...patch });
    const signal = options?.startupSignal;
    signal?.throwIfAborted();
    if (signal && (this.startupSignal || this.requestedRevision)) throw new Error('Selection already started');
    this.requested = requested;
    const run = () => this.enqueue({ kind: 'selection', patch, refreshed }, requested);
    return signal ? this.startSelection(signal, run) : run();
  }

  private async enqueue(work: SelectionWork, requested: PoHeadlessSelection): Promise<void> {
    const revision = ++this.requestedRevision;
    this.ready = false;
    this.syncDispatchReadiness();
    const refreshed = work.kind === 'selection' ? work.refreshed : [];
    const timing = () =>
      selectionTiming(
        this.options.onSelectionStep,
        revision,
        work.kind === 'selection' ? work.patch : {},
        refreshed,
        work.kind === 'contributions' ? work : undefined,
      );
    let dirty = false;
    let restrictionsDirty = false;
    const apply = async (): Promise<void> => {
      if (work.kind === 'contributions') {
        this.pendingBatch = undefined;
        this.runningBatch = work;
      }
      this.assertSelectionLive();
      if (this.packageFailure) throw this.packageFailure;
      this.applyingRevision = revision;
      this.syncDispatchReadiness();
      dirty = this.contributionsChanged;
      restrictionsDirty = this.restrictionsChanged;
      this.contributionsChanged = false;
      this.restrictionsChanged = false;
      return this.applySelection({
        revision,
        requested,
        refreshed,
        contributionsOnly: work.kind === 'contributions',
        restrictionsOnly: work.kind === 'contributions' && work.slots.size === 1 && work.slots.has('restrictions'),
        dirty,
        restrictionsDirty,
        timing: timing(),
      });
    };
    const result = this.tail
      .catch(() => undefined)
      // The session owns this pass even after the initiating plugin request releases its lease.
      .then(() => generationContext.run(undefined, apply))
      .finally(() => {
        this.runningBatch = undefined;
        if (this.applyingRevision === revision) {
          this.applyingRevision = 0;
          this.syncDispatchReadiness();
        }
      });
    this.tail = result.catch((error: unknown) => {
      if (this.appliedRevision !== revision) {
        this.contributionsChanged ||= dirty;
        this.restrictionsChanged ||= restrictionsDirty;
      }
      this.failure = error;
      this.failedRevision = revision;
      this.ready = false;
      if (this.applyingRevision === revision) this.applyingRevision = 0;
      this.syncDispatchReadiness();
      // close() marks the host disposed before draining this tail, so every selection still
      // queued at that point rejects by design. Those rejections are teardown artifacts, not
      // actionable failures, and reporting them surfaces one notice per queued contribution.
      if (!this.disposed && !this.startupSignal?.aborted) this.options.onError?.(error, 'apply');
    });
    await result;
    if (work.kind === 'contributions') return;
    await timing().timed('settle', () => this.settled(this.startupSignal));
    this.assertSelectionLive();
    this.assertApplied();
  }

  /** Drain selections, including ones queued by selection listeners. */
  async settled(signal?: AbortSignal): Promise<void> {
    let pending: Promise<void>;
    do {
      signal?.throwIfAborted();
      pending = this.tail;
      await pending;
      signal?.throwIfAborted();
    } while (pending !== this.tail);
  }

  /** Preserve a failed apply's cause instead of replacing it with the readiness error. */
  protected assertApplied(): void {
    const failure: unknown = this.failure;
    if (failure instanceof Error) throw failure;
    if (failure !== undefined)
      throw new Error(typeof failure === 'string' ? failure : 'Headless selection failed', { cause: failure });
    this.assertReady();
  }
}
