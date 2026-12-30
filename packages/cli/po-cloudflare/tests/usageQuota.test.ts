import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import type { PoWorkerEnv } from '../src/composition/poSessionObject';
import {
  chargeUsageSeconds,
  createUsageTables,
  holdUsageSlot,
  openUsageSlots,
  reserveComputerUsage,
  USAGE_LIMITS,
  usageAccount,
  usageKind,
} from '../src/composition/usageQuota';

/** Durable Object SQL over an in-memory SQLite. */
function memorySql(): SqlStorage {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...bindings: (string | number)[]) => {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
  createUsageTables(sql);
  return sql;
}

const DAY = Date.parse('2030-01-02T10:00:00Z');

describe('usage quota', () => {
  it.each(['browser', 'computer'] as const)('coalesces %s heartbeats until the lease margin', (kind) => {
    const sql = memorySql();
    const { held, staleMs } = USAGE_LIMITS[kind];
    const stamp = () => sql.exec<{ refreshed: number }>('SELECT refreshed FROM ' + held).toArray()[0]?.refreshed;
    holdUsageSlot(sql, kind, 'a', true, DAY);
    holdUsageSlot(sql, kind, 'a', true, DAY + 60_000 - 1);
    expect(stamp()).toBe(DAY);
    holdUsageSlot(sql, kind, 'a', true, DAY + 60_000);
    expect(stamp()).toBe(DAY + 60_000);
    expect(openUsageSlots(sql, kind, DAY + staleMs + 1).open).toBe(1);
  });

  it('has the agreed limits per kind', () => {
    expect(USAGE_LIMITS.browser).toMatchObject({ daily: 3600, open: 2 });
    expect(USAGE_LIMITS.computer).toMatchObject({ daily: 7200, open: 2 });
    expect(() => usageKind('gpu')).toThrow(/Invalid usage kind/u);
  });

  it('counts seconds per kind and UTC day, drops earlier days and refuses bad charges', () => {
    const sql = memorySql();
    expect(chargeUsageSeconds(sql, 'browser', 0, DAY)).toEqual({ used: 0, limit: 3600 });
    chargeUsageSeconds(sql, 'browser', 120, DAY);
    expect(chargeUsageSeconds(sql, 'browser', 30, DAY + 60_000)).toEqual({ used: 150, limit: 3600 });
    // Kinds are separate accounts.
    expect(chargeUsageSeconds(sql, 'computer', 600, DAY)).toEqual({ used: 600, limit: 7200 });
    expect(chargeUsageSeconds(sql, 'browser', 0, DAY + 24 * 3600_000)).toEqual({ used: 0, limit: 3600 });
    for (const bad of [-1, 1.5, 3601, Number.NaN])
      expect(() => chargeUsageSeconds(sql, 'computer', bad, DAY)).toThrow();
    expect(() => chargeUsageSeconds(sql, 'other' as never, 1, DAY)).toThrow(/Invalid usage kind/u);
  });

  it('caps open resources per kind, refreshes a holder, frees on close and prunes stale rows', () => {
    const sql = memorySql();
    expect(holdUsageSlot(sql, 'browser', 'a', true, DAY)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(holdUsageSlot(sql, 'browser', 'b', true, DAY)).toEqual({ ok: true, open: 2, limit: 2 });
    expect(holdUsageSlot(sql, 'browser', 'c', true, DAY)).toEqual({ ok: false, open: 2, limit: 2 });
    // A full browser count does not block a container.
    expect(holdUsageSlot(sql, 'computer', 'c', true, DAY)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(holdUsageSlot(sql, 'browser', 'a', true, DAY)).toEqual({ ok: true, open: 2, limit: 2 });
    expect(holdUsageSlot(sql, 'browser', 'b', false, DAY)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(holdUsageSlot(sql, 'browser', 'c', true, DAY)).toEqual({ ok: true, open: 2, limit: 2 });
    // 'a' was last refreshed 21 minutes ago: Cloudflare has long closed it.
    expect(holdUsageSlot(sql, 'browser', 'b', true, DAY + 21 * 60_000)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(() => holdUsageSlot(sql, 'computer', '', true, DAY)).toThrow(/Invalid session id/u);
  });

  it('frees a browser slot five minutes after its last call, and a container slot only after twenty', () => {
    const sql = memorySql();
    for (const kind of ['browser', 'computer'] as const) {
      holdUsageSlot(sql, kind, 'a', true, DAY);
      holdUsageSlot(sql, kind, 'b', true, DAY);
    }
    expect(holdUsageSlot(sql, 'browser', 'c', true, DAY + 4 * 60_000)).toMatchObject({ ok: false, open: 2 });
    expect(holdUsageSlot(sql, 'browser', 'c', true, DAY + 6 * 60_000)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(holdUsageSlot(sql, 'computer', 'c', true, DAY + 6 * 60_000)).toMatchObject({ ok: false, open: 2 });
  });

  it('counts open browsers for the settings page without opening or freeing one', () => {
    const sql = memorySql();
    expect(openUsageSlots(sql, 'browser', DAY)).toEqual({ ok: true, open: 0, limit: 2 });
    holdUsageSlot(sql, 'browser', 'a', true, DAY);
    holdUsageSlot(sql, 'browser', 'b', true, DAY + 2 * 60_000);
    expect(openUsageSlots(sql, 'browser', DAY + 3 * 60_000)).toEqual({ ok: false, open: 2, limit: 2 });
    expect(openUsageSlots(sql, 'browser', DAY + 3 * 60_000)).toEqual({ ok: false, open: 2, limit: 2 });
    // 'a' went stale; reading drops it the same way opening would.
    expect(openUsageSlots(sql, 'browser', DAY + 6 * 60_000)).toEqual({ ok: true, open: 1, limit: 2 });
  });

  it('atomically reserves remaining seconds and slots, and deduplicates retries', async () => {
    const sql = memorySql();
    chargeUsageSeconds(sql, 'computer', 3600, DAY);
    chargeUsageSeconds(sql, 'computer', 3300, DAY);
    const [a, b] = await Promise.all(
      ['a', 'b'].map(async (session) => reserveComputerUsage(sql, session, 'request', DAY + 300_000, DAY)),
    );
    expect(a).toMatchObject({ ok: true, used: 7200, open: 1 });
    expect(b).toMatchObject({ ok: false, reason: 'daily', used: 7200 });
    expect(reserveComputerUsage(sql, 'a', 'request', DAY + 300_000, DAY + 1000)).toEqual(a);
    expect(chargeUsageSeconds(sql, 'computer', 0, DAY)).toEqual({ used: 7200, limit: 7200 });
    expect(() => reserveComputerUsage(sql, 'a', 'request', DAY + 301_000, DAY)).toThrow(/changed/u);
    expect(openUsageSlots(sql, 'computer', DAY).open).toBe(1);
  });

  it('caps reservations at UTC midnight and charges the next day separately', () => {
    const sql = memorySql();
    const midnight = Date.parse('2030-01-03T00:00:00Z');
    expect(reserveComputerUsage(sql, 'a', 'before', midnight + 240_000, midnight - 60_000)).toMatchObject({
      ok: true,
      paidUntil: midnight,
      used: 60,
    });
    expect(reserveComputerUsage(sql, 'a', 'after', midnight + 300_000, midnight)).toMatchObject({
      ok: true,
      paidUntil: midnight + 300_000,
      used: 300,
    });
    expect(reserveComputerUsage(sql, 'a', 'before', midnight + 240_000, midnight + 1000)).toMatchObject({
      used: 60,
      paidUntil: midnight,
    });
    expect(chargeUsageSeconds(sql, 'computer', 0, midnight).used).toBe(300);
  });

  it('refreshes a long command slot and refuses a third container', () => {
    const sql = memorySql();
    reserveComputerUsage(sql, 'a', '0', DAY + 300_000, DAY);
    reserveComputerUsage(sql, 'b', '0', DAY + 300_000, DAY);
    expect(reserveComputerUsage(sql, 'c', '0', DAY + 300_000, DAY)).toMatchObject({ ok: false, reason: 'slot' });
    for (let minute = 1; minute <= 21; minute++) {
      const now = DAY + minute * 60_000;
      for (const session of ['a', 'b'])
        expect(reserveComputerUsage(sql, session, String(minute), now + 300_000, now).ok).toBe(true);
    }
    expect(openUsageSlots(sql, 'computer', DAY + 21 * 60_000).open).toBe(2);
  });

  it('charges the org network object in signed-in mode and the owner object otherwise', async () => {
    const network = {
      sessionUsageSeconds: vi.fn(async () => ({ used: 1, limit: 2 })),
      sessionUsageOpen: vi.fn(),
      sessionComputerReserve: vi.fn(),
    };
    const owner = {
      ownerUsageSeconds: vi.fn(async () => ({ used: 3, limit: 4 })),
      ownerUsageOpen: vi.fn(),
      ownerComputerReserve: vi.fn(),
    };
    const env = {
      PO_NETWORKS: { idFromName: (name: string) => `net:${name}`, get: vi.fn(() => network) },
      PO_OWNER: { idFromName: (name: string) => `owner:${name}`, get: vi.fn(() => owner) },
    } as unknown as Pick<PoWorkerEnv, 'PO_NETWORKS' | 'PO_OWNER'>;

    const signedIn = usageAccount(env, { org: 'o', workspaceId: 'w' }, 's', 'computer');
    expect(await signedIn.seconds(5)).toEqual({ used: 1, limit: 2 });
    await signedIn.slot(true);
    await signedIn.reserve('request', DAY);
    expect(network.sessionComputerReserve).toHaveBeenCalledWith('o', 'w', 's', 'request', DAY);
    expect(network.sessionUsageSeconds).toHaveBeenCalledWith('o', 'w', 's', 'computer', 5);
    expect(network.sessionUsageOpen).toHaveBeenCalledWith('o', 'w', 's', 'computer', true);
    expect(env.PO_NETWORKS.get).toHaveBeenCalledWith('net:o');

    // Owner mode names 'owner'; the hosted gateway's PO_OWNER view resolves that to the org's owner.
    const ownerMode = usageAccount(env, undefined, 's', 'browser');
    expect(await ownerMode.seconds(7)).toEqual({ used: 3, limit: 4 });
    await ownerMode.slot(false);
    await ownerMode.reserve('request', DAY);
    expect(owner.ownerComputerReserve).toHaveBeenCalledWith('s', 'request', DAY);
    expect(owner.ownerUsageSeconds).toHaveBeenCalledWith('browser', 7);
    expect(owner.ownerUsageOpen).toHaveBeenCalledWith('browser', 's', false);
    expect(env.PO_OWNER.get).toHaveBeenCalledWith('owner:owner');
  });
});
