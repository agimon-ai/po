import type { PoCodemodeCatalogEntry, PoCodemodeEntry, PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { describe, expect, expectTypeOf, it } from 'vitest';

describe('po-core catalog view compatibility', () => {
  it('a po-codemode entry and namespace satisfy the core catalog entry', () => {
    expectTypeOf<PoCodemodeEntry>().toExtend<PoCodemodeCatalogEntry>();
    expectTypeOf<PoCodemodeNamespace>().toExtend<PoCodemodeCatalogEntry>();
    expectTypeOf<PoCodemodeEntry['when']>().toEqualTypeOf<PoCodemodeCatalogEntry['when']>();
    expectTypeOf<PoCodemodeEntry['access']>().toEqualTypeOf<PoCodemodeCatalogEntry['access']>();
    expectTypeOf<PoCodemodeNamespace['access']>().toEqualTypeOf<PoCodemodeCatalogEntry['access']>();
    const entry: PoCodemodeCatalogEntry = {
      name: 'demo',
      declarations: 'declare const demo: {};',
    } satisfies Pick<PoCodemodeEntry, 'name' | 'declarations'>;
    expect(entry.name).toBe('demo');
  });
});
