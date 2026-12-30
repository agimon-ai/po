import type { ComputerControlReview, ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { Context, Deferred, Effect, Queue } from 'effect';

import { rethrowVoiceCause, voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import { screenHash } from './screenWatch';

const run = Effect.runPromiseWith(Context.empty());
const attempt = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: voiceBoundaryFailure });

// Size the actor lane for five seconds in flight, not a timer for launching calls.
const serviceSeconds = 5;
const capacity = 3 * serviceSeconds;
// One service window to fill the lane and one for that cohort to return.
// This is a liveness bound from admission, never a grace period from the first
// answer. A quiet window completes as soon as its reads settle.
const WINDOW_MS = 2 * serviceSeconds * 1000;
/** Nearly every Actor answers in less than three seconds. One that takes longer than this can hang, so another starts
 * beside it, once. */
const SLOW_MS = 5_500;
/** One Actor that does not know what to do proves little. The work only stops when this many agree. */
export const AGREE = 3;

/** A provider that ignores abort still costs a slot until its actual promise settles. */
export class ModelSlots {
  #used = 0;
  #released = Deferred.makeUnsafe<void>();
  #waiting = 0;

  #available() {
    return this.#used < capacity && !this.#waiting;
  }

  #waitFor(ready: () => boolean): Effect.Effect<void> {
    return Effect.suspend(() =>
      ready() ? Effect.void : Effect.andThen(Deferred.await(this.#released), this.#waitFor(ready)),
    );
  }

  readonly space = this.#waitFor(() => this.#available());

  async call<A>(
    intent: AbortSignal,
    _role: 'actor' | 'critic',
    request: (signal: AbortSignal) => Promise<A>,
    wait = false,
  ) {
    // Only the first read of a new instruction waits for admission. This conveys no selection priority.
    if (wait) this.#waiting++;
    try {
      if (wait)
        await run(
          this.#waitFor(() => this.#used < capacity),
          { signal: intent },
        ).catch(rethrowVoiceCause);
      else if (!this.#available()) return;
    } finally {
      if (wait) this.#waiting--;
    }
    intent.throwIfAborted();
    if (this.#used >= capacity) return;
    this.#used++;
    try {
      return await request(intent);
    } finally {
      this.#used--;
      const released = this.#released;
      this.#released = Deferred.makeUnsafe();
      Deferred.doneUnsafe(released, Effect.void);
    }
  }
}

export interface Sample {
  readonly id: number;
  readonly capturedAt: number;
  readonly hash: string;
  readonly original: ComputerControlScreen;
  readonly screen: ComputerControlScreen;
}

/** Overlapping Actors on one screen. One starts at once, then one whenever the screen or the conversation
 * changes, beside those still thinking. The first answer that is still usable wins and the rest are cancelled. No model
 * fiber owns the desktop. */
export function inferWindow<F, A>(options: {
  intent: AbortSignal;
  slots: ModelSlots;
  review?: ComputerControlReview;
  observe(screen: ComputerControlScreen): boolean;
  /** Called for every Actor, so each one reads the latest words and evidence. */
  context(sample?: Sample): F;
  decide(frame: F, signal: AbortSignal): Promise<A | undefined>;
  /** Checked against the latest screen when the answer arrives. */
  accept(answer: A): boolean;
  /** Asked about an answer that was not accepted. True when what it wants to use has changed since the round began. No
   * later answer of this round can use it either, so the round ends and the next one reads the new screen. */
  outdated?(answer: A): boolean;
  /** The answer says that this Actor does not know what to do. Any other usable answer wins over it. */
  unsure?(answer: A): boolean;
  /** From 0 to 100. An answer below the bar lets the Actors that are already thinking finish. The best one wins then. */
  sure?(answer: A): number;
  bar?: number;
  /** Something was said. Returns how to stop listening. */
  onSpeech?(nudge: () => void): () => void;
}): Promise<A | undefined> {
  const { intent, review, slots } = options;
  const program = Effect.gen(function* () {
    const changed = yield* Queue.sliding<void>(1);
    const fire = yield* Queue.sliding<void>(1);
    let latest: Sample | undefined;
    let answer: A | undefined;
    let doubt: A | undefined;
    let best: { readonly answer: A; readonly sure: number } | undefined;
    let doubts = 0;
    let pending = 0;
    let started = 0;
    const thinking = new Set<number>();
    /** The Actors that a usable but uncertain step still waits for. Later ones may win, but nothing waits for them. */
    let last: number | undefined;
    let samples = 0;
    let due = false;
    let outdated = false;
    let active = true;
    let failure: unknown;
    const nudge = () => {
      if (!active || intent.aborted) return;
      due = true;
      Queue.offerUnsafe(fire, undefined);
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const stopSpeech = options.onSpeech?.(nudge);
        const stopScreen = review?.onSample?.((original) => {
          if (!active || intent.aborted) return;
          const screen = structuredClone(original);
          for (const element of screen.elements) {
            Object.freeze(element.actions);
            Object.freeze(element.nativeActions);
            Object.freeze(element);
          }
          Object.freeze(screen.elements);
          Object.freeze(screen);
          if (!options.observe(screen)) return;
          latest = { screen, original, hash: screenHash(screen), id: ++samples, capturedAt: Date.now() };
          nudge();
        });
        return () => {
          stopSpeech?.();
          stopScreen?.();
        };
      }),
      (stop) =>
        Effect.sync(() => {
          active = false;
          stop();
        }),
    );
    const start = Effect.gen(function* () {
      due = false;
      pending++;
      const id = ++started;
      thinking.add(id);
      const actor = Effect.gen(function* () {
        const result = yield* Effect.result(
          attempt(async (signal) => options.decide(options.context(latest), AbortSignal.any([intent, signal]))),
        );
        pending--;
        thinking.delete(id);
        if (result._tag === 'Failure') {
          failure = result.failure;
        } else if (result.success === undefined || answer !== undefined) {
          // Nothing to use, or another one was first.
        } else if (!options.accept(result.success)) {
          outdated ||= options.outdated?.(result.success) ?? false;
        } else {
          const sure = options.sure?.(result.success) ?? 100;
          if (!options.unsure?.(result.success)) {
            if (sure >= (options.bar ?? 0)) answer = result.success;
            else {
              if (!best || sure > best.sure) best = { answer: result.success, sure };
              // While somebody speaks, new Actors start all the time.
              if (sure > 0) last ??= started;
            }
          } else {
            doubt = result.success;
            if (++doubts >= AGREE) answer = doubt;
            else if (pending + doubts < AGREE) nudge();
          }
        }
        Queue.offerUnsafe(changed, undefined);
      });
      yield* Effect.forkScoped(actor, { startImmediately: true });
    });
    yield* start;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* Queue.take(fire);
          // A full lane waits for a place, then reads the newest screen.
          do {
            yield* slots.space;
            if (active) yield* start;
            // Ask enough others at once, so that agreement takes one more answer and not several in a row.
          } while (active && doubts > 0 && answer === undefined && pending + doubts < AGREE);
        }),
      ),
    );
    yield* Effect.forkScoped(
      Effect.andThen(
        Effect.sleep(SLOW_MS),
        Effect.sync(() => {
          if (started === 1) nudge();
        }),
      ),
    );
    const collect = Effect.gen(function* () {
      while (
        answer === undefined &&
        !outdated &&
        (last === undefined ? pending > 0 || due : [...thinking].some((id) => id <= last!))
      )
        yield* Queue.take(changed);
    });
    yield* Effect.timeoutOption(collect, WINDOW_MS);
    active = false;
    if (answer === undefined && outdated) return undefined;
    // The screen can have moved on while the others were thinking.
    if (answer === undefined && best && options.accept(best.answer)) answer = best.answer;
    if (answer === undefined) answer = doubt;
    if (answer === undefined && failure !== undefined) return yield* Effect.fail(failure);
    return answer;
  });
  return run(Effect.scoped(program), { signal: intent }).catch(rethrowVoiceCause);
}
