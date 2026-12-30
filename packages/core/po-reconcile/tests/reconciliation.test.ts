import { describe, expect, it } from 'vitest';

import { fingerprint, OperationLedger, Reconciler, type Proposal } from '../src/exports';

function fixture() {
  const engine = new Reconciler();
  const frame = (text: string, x = 1) =>
    new Map([
      ['node', fingerprint('note')],
      ['text', fingerprint(text)],
      ['x', fingerprint(x)],
    ]);
  const base = engine.observe(frame('old'));
  const edit: Proposal = {
    id: 'a',
    actor: 'session-a',
    intent: 1,
    base,
    reads: ['node'],
    writes: ['text'],
    expected: new Map([['text', fingerprint('new')]]),
  };
  return { engine, frame, edit };
}

describe('reconciliation', () => {
  it('canonicalizes records, not ordered lists or missing data', () => {
    expect(fingerprint({ b: 2, a: 1 })).toBe(fingerprint({ a: 1, b: 2 }));
    expect(
      new Set([{}, { a: undefined }, { a: null }, [1, 2], [2, 1], 'undefined', undefined].map(fingerprint)),
    ).toHaveLength(7);
    expect(() => fingerprint(NaN)).toThrow();
  });
  it('keeps independent changes, refuses observed ABA and deletion, never revives old intent', () => {
    const { engine, frame, edit } = fixture();
    engine.observe(frame('old', 2));
    expect(engine.check(edit, 1)).toBe('ready');
    expect(engine.check(edit, 2)).toBe('superseded');
    engine.observe(frame('other'), 'human');
    engine.observe(frame('old'));
    expect(engine.check(edit, 1)).toBe('conflict');
    engine.observe(new Map());
    engine.observe(frame('new'));
    expect(engine.check(edit, 1)).toBe('conflict');
  });
  it('distinguishes satisfied from authored, and never assumes a partial match is success', () => {
    const { engine, frame, edit } = fixture();
    const current = engine.observe(frame('new', 3));
    expect(engine.begin(edit, 1)).toBe('satisfied');
    expect(current.get('text')?.actor).toBeUndefined();
    expect(engine.check({ ...edit, writes: ['text', 'x'] }, 1)).toBe('conflict');
  });
  it('serializes conflicting writers, fences readers and suppresses duplicates across settlement', () => {
    const { engine, edit } = fixture();
    const b = { ...edit, id: 'b', actor: 'session-b' };
    expect(engine.begin(edit, 1)).toBe('ready');
    expect(engine.begin(b, 1)).toBe('busy');
    expect(engine.begin({ ...b, writes: ['node'] }, 1)).toBe('busy');
    expect(engine.begin({ ...b, writes: ['x'] }, 1)).toBe('ready');
    engine.settle('b', 'rejected');
    engine.settle('a', 'unknown');
    expect(engine.check({ ...b, id: 'c' }, 1)).toBe('busy');
    engine.settle('a', 'confirmed');
    expect(engine.begin({ ...b, id: 'c' }, 1)).toBe('conflict');
    expect(engine.begin(edit, 1)).toBe('duplicate');
    expect(engine.receipt('a')).toEqual({ actor: 'session-a', outcome: 'confirmed' });
    expect(() => engine.settle('a', 'confirmed')).toThrow();
  });
});

describe('OperationLedger', () => {
  it('consumes only issued selections, exactly once', () => {
    const ledger = new OperationLedger<string>();
    const foreign = new OperationLedger<string>().select();
    expect(ledger.reject(foreign, 'conflict')).toBe(false);
    expect(ledger.reserve(foreign, 'a', 'f').kind).toBe('withheld');
    expect(ledger.disposition(foreign)).toBeUndefined();
    for (const reason of ['conflict', 'withheld', 'cancelled_before_dispatch'] as const) {
      const id = ledger.select();
      expect(ledger.reject(id, reason)).toBe(true);
      expect(ledger.reject(id, 'withheld')).toBe(false);
      expect(ledger.reserve(id, 'a', 'f').kind).toBe('withheld');
      expect(ledger.disposition(id)).toBe(reason);
    }
    expect(ledger.blocked('f')).toBe(false);
  });
  it.each(['sent', 'unknown', 'satisfied'] as const)(
    'joins concurrent and settled work until verification of %s',
    async (delivery) => {
      const ledger = new OperationLedger<string>();
      const ids = Array.from({ length: 12 }, () => ledger.select());
      const attempts = await Promise.all(
        ids.map((id) => Promise.resolve().then(() => ledger.reserve(id, 'exact', 'f'))),
      );
      const owner = attempts[0];
      if (owner?.kind !== 'reserved') throw new Error('missing owner');
      const { operationId, result } = owner;
      for (const [i, id] of ids.entries()) {
        expect(ledger.disposition(id)).toBe(i === 0 ? 'reserved' : 'joined');
        expect(ledger.reserve(id, 'exact', 'f').kind).toBe('withheld');
        expect(ledger.reject(id, 'conflict')).toBe(false);
        const attempt = attempts[i];
        if (!attempt || attempt.kind === 'withheld') throw new Error('missing reservation');
        expect(attempt.operationId).toBe(operationId);
        expect(attempt.result).toBe(result);
      }
      expect(ledger.verify(operationId)).toBe(false);
      if (delivery !== 'satisfied') {
        expect(ledger.dispatch(operationId)).toBe(true);
        expect(ledger.dispatch(operationId)).toBe(false);
      }
      const blocked = ledger.select();
      expect(ledger.reserve(blocked, 'other', 'f').kind).toBe('withheld');
      expect(ledger.disposition(blocked)).toBe('withheld');
      expect(ledger.reserve(ledger.select(), 'other', 'g').kind).toBe('reserved');
      expect(ledger.settle(operationId, delivery, 'receipt')).toBe(true);
      expect(ledger.dispatch(operationId)).toBe(false);
      expect(ledger.blocked('f')).toBe(true);
      const late = ledger.reserve(ledger.select(), 'exact', 'f');
      expect(late.kind).toBe('joined');
      if (late.kind === 'joined') expect(late.result).toBe(result);
      await expect(result).resolves.toBe('receipt');
      expect(ledger.reserve(ledger.select(), 'other', 'f').kind).toBe('withheld');
      expect(ledger.verify(operationId)).toBe(true);
      expect(ledger.status(operationId)).toEqual({ verified: true, delivery, dispatched: delivery !== 'satisfied' });
      expect(ledger.blocked('f')).toBe(false);
      expect(ledger.reserve(blocked, 'other', 'f').kind).toBe('withheld');
      expect(ledger.reserve(ledger.select(), 'exact', 'f').kind).toBe('reserved');
      expect(ledger.verify(operationId)).toBe(false);
      expect(ledger.settle(operationId, 'unsent', 'late')).toBe(false);
      expect(ledger.blocked('f')).toBe(true);
    },
  );
  it('releases unsent work without giving old callbacks ownership of its replacement', async () => {
    const ledger = new OperationLedger<number>();
    const old = ledger.reserve(ledger.select(), 'a', 'f');
    if (old.kind !== 'reserved') throw new Error('missing reservation');
    expect(ledger.settle(old.operationId, 'unsent', 1)).toBe(true);
    const current = ledger.reserve(ledger.select(), 'b', 'f');
    if (current.kind !== 'reserved') throw new Error('missing replacement');
    expect(current.operationId).not.toBe(old.operationId);
    ledger.verify(old.operationId);
    expect(ledger.settle(old.operationId, 'sent', 2)).toBe(false);
    expect(ledger.blocked('f')).toBe(true);
    expect(ledger.status(current.operationId)).toEqual({ verified: false, dispatched: false });
    await expect(old.result).resolves.toBe(1);
  });
});
