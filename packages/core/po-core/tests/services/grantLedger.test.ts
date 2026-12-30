import { describe, expect, it } from 'vitest';

import { createGrantLedger, GRANT_TTL_MS, type GrantKey } from '../../src/services/grantLedger';

const key: GrantKey = { sessionId: 's1', owner: 'po-browse', operationName: 'browser.fill', pin: 'p1' };

describe('grant ledger', () => {
  it('consumes a minted grant once', async () => {
    const ledger = createGrantLedger();
    await ledger.mint(key);
    expect(ledger.consume(key)).toBe(true);
    expect(ledger.consume(key)).toBe(false);
  });

  it('lets only one of two concurrent consumers succeed', async () => {
    const ledger = createGrantLedger();
    await ledger.mint(key);
    const results = await Promise.all([
      Promise.resolve().then(() => ledger.consume(key)),
      Promise.resolve().then(() => ledger.consume(key)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('refuses a grant from another session and any field mismatch', async () => {
    const ledger = createGrantLedger();
    await ledger.mint(key);
    expect(ledger.consume({ ...key, sessionId: 's2' })).toBe(false);
    expect(ledger.consume({ ...key, owner: 'other' })).toBe(false);
    expect(ledger.consume({ ...key, operationName: 'browser.type' })).toBe(false);
    expect(ledger.consume({ ...key, pin: 'p2' })).toBe(false);
    expect(ledger.consume(key)).toBe(true);
  });

  it('refuses an expired grant', async () => {
    let time = 1_000;
    const ledger = createGrantLedger({ now: () => time });
    await ledger.mint(key);
    time += GRANT_TTL_MS;
    expect(ledger.consume(key)).toBe(false);
  });

  it('keeps at most the cap per session, dropping the oldest', async () => {
    const ledger = createGrantLedger({ maxPerSession: 2 });
    for (const pin of ['a', 'b', 'c']) await ledger.mint({ ...key, pin });
    await ledger.mint({ ...key, sessionId: 's2', pin: 'a' });
    expect(ledger.consume({ ...key, pin: 'a' })).toBe(false);
    expect(ledger.consume({ ...key, pin: 'b' })).toBe(true);
    expect(ledger.consume({ ...key, pin: 'c' })).toBe(true);
    expect(ledger.consume({ ...key, sessionId: 's2', pin: 'a' })).toBe(true);
  });

  it('clears one session without touching another', async () => {
    const ledger = createGrantLedger();
    await ledger.mint(key);
    await ledger.mint({ ...key, sessionId: 's2' });
    await ledger.clear('s1');
    expect(ledger.consume(key)).toBe(false);
    expect(ledger.consume({ ...key, sessionId: 's2' })).toBe(true);
  });
});
