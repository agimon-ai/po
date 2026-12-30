import { describe, expect, it } from 'vitest';

import { PersistedIdSet, serializedWriter } from '../../src/services/durableQueue/terminatingCalls';

describe('terminating calls persistence (plan P4)', () => {
  it('restores ids from the store and writes every later change through, last state wins', async () => {
    const writes: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const save = serializedWriter(
      async (ids) => {
        await gate;
        writes.push([...ids]);
      },
      () => undefined,
    );
    const set = new PersistedIdSet();
    set.bind(['restored-1'], save);
    set.add('call-2');
    set.delete('restored-1');
    set.add('call-2');
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([...set]).toEqual(['call-2']);
    expect(writes.at(-1)).toEqual(['call-2']);
    // Coalesced: the gate held the first write, later changes collapse into one final write.
    expect(writes.length).toBeLessThanOrEqual(2);
  });

  it('reports write failures without throwing and keeps the in-memory set authoritative', async () => {
    const errors: unknown[] = [];
    const set = new PersistedIdSet();
    set.bind(
      [],
      serializedWriter(
        async () => {
          throw new Error('disk full');
        },
        (error) => errors.push(error),
      ),
    );
    set.add('a');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(set.has('a')).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('works as a plain Set before it is bound', () => {
    const set = new PersistedIdSet();
    set.add('x');
    expect(set.delete('x')).toBe(true);
    expect(set.size).toBe(0);
  });
});
