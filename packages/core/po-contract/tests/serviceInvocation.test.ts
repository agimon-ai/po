import { expectTypeOf, it } from 'vitest';

import type { PoInvocationCapabilities, PoInvocationSignal } from '../src/exports/serviceInvocation';

type Reader = { readText(path: string, signal: AbortSignal): Promise<string> };
type ReadCall = PoInvocationCapabilities<Reader>;

it('requires cancellation and exposes only readonly authorized operations', () => {
  expectTypeOf<ReadCall>().toExtend<PoInvocationSignal>();
  expectTypeOf<Reader>().not.toExtend<ReadCall>();
  expectTypeOf<PoInvocationSignal>().not.toExtend<ReadCall>();
  expectTypeOf<keyof ReadCall>().toEqualTypeOf<'readText' | 'signal'>();
  expectTypeOf<ReadCall>().toEqualTypeOf<Readonly<Reader> & { readonly signal: AbortSignal }>();
});
