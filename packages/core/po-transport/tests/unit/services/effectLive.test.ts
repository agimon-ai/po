import { createLiveValue } from '@agimon-ai/po-contract';
import { Effect, Exit, Scope, Stream, SubscriptionRef } from 'effect';
import { describe, expect, it } from 'vitest';

import { liveFromRef, streamInto } from '../../../src/services/effectLive';

describe('effectLive', () => {
  it('streams every element into a live value in order', async () => {
    const live = createLiveValue(0);
    const seen: number[] = [];
    live.subscribe((value) => void seen.push(value));
    await Effect.runPromise(streamInto(Stream.make(1, 2, 3), live));
    expect(live.value).toBe(3);
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('follows a SubscriptionRef until its scope closes', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const ref = yield* SubscriptionRef.make('a');
        const scope = yield* Scope.make();
        const live = yield* Scope.provide(liveFromRef(ref), scope);
        expect(live.value).toBe('a');
        yield* SubscriptionRef.set(ref, 'b');
        yield* Effect.sleep(5);
        expect(live.value).toBe('b');
        yield* Scope.close(scope, Exit.void);
        yield* SubscriptionRef.set(ref, 'c');
        yield* Effect.sleep(5);
        expect(live.value).toBe('b');
      }),
    );
  });
});
