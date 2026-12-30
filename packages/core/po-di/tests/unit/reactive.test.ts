import { Effect, Stream } from 'effect';
import { expect, it } from 'vitest';

import { DiReactiveCell } from '../../src/exports/reactive';

it('detaches and deep freezes data and emits only semantic changes', async () => {
  const initial = { items: [1] };
  const cell = new DiReactiveCell(1, initial);
  initial.items.push(2);
  expect(Object.isFrozen(cell.read().value.items)).toBe(true);
  expect(cell.read().value.items).toEqual([1]);
  const seen = Effect.runPromise(Stream.runCollect(Stream.take(cell.changes, 2)));
  expect(cell.commit(1, { items: [1] })).toBe(false);
  expect(cell.commit(1, initial)).toBe(true);
  expect((await seen).map((s) => s.dataRevision)).toEqual([0, 1]);
  expect(cell.commit(1, { items: [] }, 0)).toBe(false);
});

it('rejects stale writers even when equality causes reentrant replacement', () => {
  const cell: DiReactiveCell<number> = new DiReactiveCell<number>(1, 0, () => {
    cell.replace(1, 2, 3);
    return false;
  });
  expect(cell.commit(1, 1)).toBe(false);
  expect(cell.commit(1, 2)).toBe(false);
  expect(cell.replace(2, 1, 0)).toBe(false);
  expect(cell.read()).toEqual({ generation: 2, dataRevision: 0, value: 3 });
});

it('keeps the prior snapshot on unsupported mutable built-ins', () => {
  const cell = new DiReactiveCell<unknown>(1, null);
  expect(() => cell.commit(1, new Map())).toThrow(TypeError);
  expect(cell.read().value).toBeNull();
});
