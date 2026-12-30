import { Effect, Semaphore } from 'effect';
import { Clock } from 'effect/Clock';

import { SwitchFailure } from '../../dataTypes/sessionSwitchErrors';
import { fold } from './execution';
import type { Journal } from './journal';
import { normalize, sourceKey } from './ops';
import type { SwitchPorts, SwitchReceipt, Member } from './type';

const external = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof SwitchFailure ? cause : new SwitchFailure({ cause })),
  });

/** Bound each admission operation, including all its retries, even if the host ignores cancellation. */
export function storage(ports: SwitchPorts, signal: AbortSignal, journal: Journal, now: () => number = Date.now) {
  const writes = Semaphore.makeUnsafe(1);
  const withDeadline = async <A>(operation: Effect.Effect<A, SwitchFailure>, member?: AbortSignal) => {
    const parent = member ? AbortSignal.any([signal, member]) : signal;
    parent.throwIfAborted();
    const bounded = operation.pipe(
      Effect.timeoutOrElse({
        duration: ports.timeoutMs ?? 300000,
        orElse: () => Effect.fail(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      }),
    );
    try {
      return await Effect.runPromise(ports.clock ? Effect.provideService(bounded, Clock, ports.clock) : bounded, {
        signal: parent,
      });
    } catch (error) {
      // Preserve the withdrawing caller's reason rather than exposing a fiber interruption.
      parent.throwIfAborted();
      // Host callers distinguish protocol errors from timeouts by identity.
      throw error instanceof SwitchFailure ? error.cause : error;
    }
  };
  const source = external((local) => ports.source(local));
  const readBack = external((local) => ports.readCommitted!(local)).pipe(Effect.map(normalize));
  const read = (item?: Member) =>
    withDeadline(
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = yield* source;
          const base = ports.readCommitted ? yield* readBack : {};
          if (item) {
            const { target } = fold(base, [item]);
            yield* external((local) => item.validate({ ...base, ...target }, local));
          }
          if (!ports.readCommitted && !item) return { source: before, base };
          const after = yield* source;
          if (after.revision === before.revision && sourceKey(before) === sourceKey(after))
            return { source: after, base };
        }
        return yield* Effect.fail(new SwitchFailure({ cause: new Error('Stale switch source.') }));
      }),
      item?.signal,
    );
  const save = async (receipt: SwitchReceipt) => {
    receipt.timestamp = now();
    journal.attach(receipt);
    const epoch = receipt.seq;
    try {
      const snapshot = structuredClone(receipt);
      // The caller can time out while waiting or writing. Cancel queued work, but
      // once an append starts, hold its permit until the host actually settles.
      await withDeadline(
        external((local) => {
          const append = external(async () => {
            local.throwIfAborted();
            await ports.save(snapshot, local);
          });
          return Effect.runPromise(writes.withPermits(1)(Effect.uninterruptible(append)), { signal: local });
        }),
      );
      if (epoch !== journal.seq) throw new Error('Expired switch receipt.');
    } catch (error) {
      receipt.persistenceFailed = true;
      throw error;
    }
  };
  return {
    read,
    save,
    readBack: () => withDeadline(readBack),
    source: () => withDeadline(source),
    // Shutdown has cancelled all waiters. Join any durable append still holding the permit.
    drain: writes.withPermits(1)(Effect.void),
  };
}
