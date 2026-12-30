import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { Effect } from 'effect';
/**
 * The kernel contribution registry.
 *
 * DESIGN PATTERNS:
 * - Pure function of registered contributions plus the active layer set. Every
 *   push recomputes from that state, so there is no incremental bookkeeping to
 *   drift out of sync.
 * - Each slot applies one list at a time. A sink that awaits is never called
 *   again until it settles; changes made meanwhile coalesce into one follow-up
 *   push of the latest list, which keeps a host's whole-list setter in order.
 * - Flushes are serialized on one tail and visit dirty slots in order. A sink
 *   that does not settle within the bound is reported and skipped by later
 *   flushes until it settles, so it cannot hold back the other slots.
 * - A slot lists contributions by the rank its source first registered at, then
 *   by declaration position. A source keeps its rank across remounts, so a hot
 *   reload never moves its tools, commands or hooks behind another package's.
 * - Registration coalesces into one microtask flush, so composing forty
 *   packages at startup costs one push per slot rather than forty.
 * - A slot handle is bound to the slot it defined. Once disposed, its writes
 *   are rejected even when a new slot later takes the same name.
 *
 * AVOID:
 * - Pushing a slot whose active list is unchanged. Hosts treat a set call as a
 *   structural change, and a redundant one is visible to the user.
 * - Throwing out of a push loop early. One broken sink must not stop the rest
 *   of the surfaces from reaching the host.
 */

import { runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type {
  PoKernel,
  KernelContribution,
  KernelRegistration,
  KernelSlotHandle,
  KernelSlotSink,
} from '../../types/kernel';
import { runWithHostTelemetry } from '../hostTelemetry';

interface SlotState {
  readonly name: string;
  readonly sink: KernelSlotSink<unknown>;
  readonly entries: Map<number, KernelContribution<unknown>>;
  pushed: readonly unknown[] | undefined;
  disposed: boolean;
  /** The application in flight, including the follow-ups queued while it ran. */
  running: Promise<void> | undefined;
  again: boolean;
  againForced: boolean;
  /** Set when `running` outlived the bound; later flushes queue a follow-up without waiting. */
  stalled: boolean;
}

const DISPOSED_MESSAGE = 'The kernel is disposed';
/** Longest a flush waits for one sink before reporting it and moving on. */
const SINK_TIMEOUT_MS = 10_000;
const TIMED_OUT = Symbol('timed out');
function sameList(left: readonly unknown[] | undefined, right: readonly unknown[]): boolean {
  if (left === undefined || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface CreatePoKernelOptions {
  readonly telemetry?: PoHostTelemetryService;
  /** Layers active at creation, usually `resolveLayers(config, preset)`. */
  readonly activeLayers?: readonly string[];
  /** Longest a flush waits for one sink; defaults to ten seconds. */
  readonly sinkTimeoutMs?: number;
  /** Receives a failed flush no caller awaits, such as the one a registration schedules. */
  readonly onError?: (error: Error) => void;
}

export function createPoKernel(options: CreatePoKernelOptions = {}): PoKernel {
  const sinkTimeoutMs = options.sinkTimeoutMs ?? SINK_TIMEOUT_MS;
  const slots = new Map<string, SlotState>();
  const dirty = new Set<string>();
  /** Slots whose values render differently without the list itself changing. */
  const forced = new Set<string>();
  let layers = new Set(options.activeLayers ?? []);
  let sequence = 0;
  /** Cold registration rank of each source, kept after its contributions leave so a remount keeps its place. */
  const ranks = new Map<string, number>();
  let tail: Promise<void> = Promise.resolve();
  let scheduled: Promise<void> | undefined;
  let disposed = false;

  const activeOf = (slot: SlotState, selected: ReadonlySet<string> = layers): readonly unknown[] =>
    [...slot.entries.entries()]
      .sort(
        ([leftKey, left], [rightKey, right]) =>
          ranks.get(left.source)! - ranks.get(right.source)! || leftKey - rightKey,
      )
      .filter(([, entry]) => entry.layer === undefined || selected.has(entry.layer))
      .map(([, entry]) => entry.value);

  // Applies the latest list, then once more for every change queued while the sink ran. Only the
  // last attempt's failure counts: a later success supersedes an earlier failure.
  const drive = async (slot: SlotState, force: boolean): Promise<void> => {
    let failure: { error: unknown } | undefined;
    do {
      const forceThis = force || slot.againForced;
      force = false;
      slot.again = false;
      slot.againForced = false;
      if (slot.disposed) return;
      const active = activeOf(slot);
      if (!forceThis && sameList(slot.pushed, active)) continue;
      try {
        await slot.sink(active);
        // Cache only an acknowledged application, so a recovered sink is retried with the same values.
        slot.pushed = active;
        failure = undefined;
      } catch (error) {
        failure = { error };
      }
    } while (slot.again);
    if (failure !== undefined)
      throw failure.error instanceof Error
        ? failure.error
        : new Error(describe(failure.error), { cause: failure.error });
  };

  const push = (slot: SlotState, force: boolean): Promise<void> => {
    if (slot.running !== undefined) {
      slot.again = true;
      slot.againForced ||= force;
      return slot.running;
    }
    const run = drive(slot, force).finally(() => {
      slot.running = undefined;
      slot.stalled = false;
    });
    slot.running = run;
    return run;
  };

  const apply = async (slot: SlotState, force: boolean, failures: string[]): Promise<void> => {
    if (slot.disposed) return;
    if (slot.stalled) {
      // Queues a rerun on the stalled run; its outcome was already observed by the flush that timed out.
      void push(slot, force);
      failures.push(`${slot.name}: an earlier application has not settled`);
      return;
    }
    const outcome = await runPoBoundaryPromise(
      Effect.promise(() =>
        push(slot, force).then(
          () => undefined,
          (error: unknown) => ({ error }),
        ),
      ).pipe(
        Effect.raceFirst(
          Effect.callback<typeof TIMED_OUT>((resume) => {
            const timer = setTimeout(() => resume(Effect.succeed(TIMED_OUT)), sinkTimeoutMs);
            return Effect.sync(() => clearTimeout(timer));
          }),
        ),
      ),
    );
    if (outcome === TIMED_OUT) {
      if (slot.running !== undefined) slot.stalled = true;
      failures.push(`${slot.name}: did not apply within ${sinkTimeoutMs}ms`);
    } else if (outcome !== undefined) {
      failures.push(`${slot.name}: ${describe(outcome.error)}`);
    }
  };

  const flush = (): Promise<void> => {
    const run = tail
      .catch(() => undefined)
      .then(async () => {
        if (dirty.size === 0) return;
        const pending = [...dirty];
        const pendingForced = new Set(forced);
        dirty.clear();
        forced.clear();
        const failures: string[] = [];
        for (const name of pending) {
          const slot = slots.get(name);
          if (slot) await apply(slot, pendingForced.has(name), failures);
        }
        if (failures.length > 0) throw new Error(`Kernel slots failed to apply: ${failures.join('; ')}`);
      });
    tail = run;
    return run;
  };

  const schedule = (): void => {
    if (scheduled) return;
    scheduled = Promise.resolve().then(() => {
      scheduled = undefined;
      // A scheduled flush is fire and forget; `refresh` is how a caller waits. Hosts route the failure
      // through `onError`; a kernel without one still reports it rather than dropping it.
      return flush().catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(describe(error), { cause: error });
        if (options.onError) {
          options.onError(failure);
          return undefined;
        }
        return runWithHostTelemetry(options.telemetry, Effect.logError(failure.message, failure));
      });
    });
  };

  const markDirty = (name: string): void => {
    dirty.add(name);
  };

  const contributeTo = <TValue>(state: SlotState, entry: KernelContribution<TValue>): KernelRegistration => {
    if (disposed) throw new Error(DISPOSED_MESSAGE);
    if (state.disposed) throw new Error(`Kernel slot ${state.name} is disposed`);
    const key = sequence++;
    if (!ranks.has(entry.source)) ranks.set(entry.source, ranks.size);
    state.entries.set(key, entry as KernelContribution<unknown>);
    markDirty(state.name);
    schedule();
    let removed = false;
    return {
      dispose(): void {
        if (removed) return;
        removed = true;
        state.entries.delete(key);
        // A retired slot's registration must not dirty the slot that took its name.
        if (state.disposed) return;
        markDirty(state.name);
        schedule();
      },
    };
  };

  const contribute = <TValue>(slot: string, entry: KernelContribution<TValue>): KernelRegistration => {
    if (disposed) throw new Error(DISPOSED_MESSAGE);
    const state = slots.get(slot);
    if (!state)
      throw new Error(`Unknown kernel slot: ${slot}. Defined slots: ${[...slots.keys()].join(', ') || 'none'}`);
    return contributeTo(state, entry);
  };

  return {
    get activeLayers(): readonly string[] {
      return [...layers];
    },
    get slots(): readonly string[] {
      return [...slots.keys()];
    },
    defineSlot<TValue>(name: string, sink: KernelSlotSink<TValue>): KernelSlotHandle<TValue> {
      if (disposed) throw new Error(DISPOSED_MESSAGE);
      if (slots.has(name)) throw new Error(`Kernel slot already defined: ${name}`);
      const state: SlotState = {
        name,
        sink: sink as KernelSlotSink<unknown>,
        entries: new Map(),
        pushed: undefined,
        disposed: false,
        running: undefined,
        again: false,
        againForced: false,
        stalled: false,
      };
      slots.set(name, state);
      return {
        name,
        contribute: (entry) => contributeTo(state, entry),
        dispose(): void {
          if (state.disposed) return;
          state.disposed = true;
          if (slots.get(name) !== state) return;
          slots.delete(name);
          dirty.delete(name);
          forced.delete(name);
        },
      };
    },
    contribute,
    async setActiveLayers(next: readonly string[]): Promise<void> {
      if (disposed) throw new Error(DISPOSED_MESSAGE);
      layers = new Set(next);
      for (const name of slots.keys()) markDirty(name);
      await flush();
    },
    async refresh(slot?: string): Promise<void> {
      if (disposed) throw new Error(DISPOSED_MESSAGE);
      if (slot === undefined) {
        for (const name of slots.keys()) {
          markDirty(name);
          forced.add(name);
        }
      } else if (slots.has(slot)) {
        markDirty(slot);
        forced.add(slot);
      }
      await flush();
    },
    activeValues<TValue>(slot: string, previewLayers?: ReadonlySet<string>): readonly TValue[] {
      const state = slots.get(slot);
      return state ? (activeOf(state, previewLayers) as readonly TValue[]) : [];
    },
    contributions<TValue>(slot: string): readonly KernelContribution<TValue>[] {
      const state = slots.get(slot);
      return state ? ([...state.entries.values()] as readonly KernelContribution<TValue>[]) : [];
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const state of slots.values()) state.disposed = true;
      slots.clear();
      dirty.clear();
    },
  };
}
