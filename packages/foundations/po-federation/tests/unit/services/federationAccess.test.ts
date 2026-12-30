import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import type { FederationEnvelope } from '@agimon-ai/po-core';
import { poApiCallerFrom, PO_API_CALLER_FEDERATION_HEADER } from '@agimon-ai/po-core/packageApi';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { afterEach, describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../../generated/migrations';
import {
  createFederationAdmissions,
  createFederationFeedStore,
  createFederationGrantStore,
  createFederationHomeAccess,
  createFederationReplayStore,
} from '../../../src/services/federationAccess';
import type { FederationDatabase } from '../../../src/services/federationAccess/type';

const [contribution] = contributions;
const directories: string[] = [];
const databases: Extract<FederationDatabase, { close: unknown }>[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) await database.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
async function open(file?: string) {
  const database = await createNodePlatform().sqlite.open(file ?? ':memory:', BACKGROUND_CONTEXT);
  databases.push(database);
  return database;
}
const person = { issuer: 'https://issuer.example', subject: 'person' };
const caller = { principal: person, org: 'org', device: { keyId: 'key' } };
function grant(now: number): FederationEnvelope<'po/grant/v1'> {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return signEnvelope(
    keys.privateKey,
    'po/grant/v1',
    {
      ...person,
      deviceKeyId: 'key',
      grantId: 'grant',
      revocationEpoch: 1,
      networkId: 'network',
      workspaceId: 'workspace',
      callingHostId: 'caller',
      targetHostId: 'home',
      operations: ['run'],
      constraints: {},
      issuedAt: now,
      notBefore: now,
      expiresAt: now + 30 * 86400_000,
      redelegable: false,
    },
    NodeWebSecurityCryptoLive,
  );
}

describe('migrated federation authority', () => {
  it('locks both dialects under one prefix', async () => {
    const lock = JSON.parse(
      await fs.promises.readFile(new URL('../../../drizzle/migrations.lock.json', import.meta.url), 'utf8'),
    );
    expect(lock.prefix).toBe(contribution.prefix);
    for (const dialect of ['postgres', 'sqlite'] as const) {
      expect(lock.revisions[dialect]).toHaveLength(1);
      expect(contribution.migrations[dialect]).toMatchObject([{ version: 1, name: 'baseline' }]);
    }
  });

  it('runs migrated authority stores on PostgreSQL', { timeout: 30_000 }, async () => {
    const db = await createTestPoDb(await openPgliteConnection());
    try {
      const ns = db.namespace(contribution.prefix, { ownerPackage: contribution.ownerPackage });
      await ns.migrate(contribution.migrations, models);
      await exerciseStores(scopedNamespace(ns));
    } finally {
      await db.close();
    }
  });
  async function exerciseStores(database: FederationDatabase) {
    const now = 1_800_000_000_000;
    const replay = await createFederationReplayStore(database);
    expect(await replay.admit('scope', 'nonce', now + 1000, now)).toBe(true);
    const home = await createFederationHomeAccess(database);
    await home.share('workspace', person, ['view']);
    const feed = await createFederationFeedStore(database);
    await feed.saveFeed(person.issuer, { cursor: 1, records: [] });
    await feed.saveFeed(person.issuer, { cursor: 2, records: [] });
    expect((await feed.feed(person.issuer)).cursor).toBe(2);
    const ports = { now: () => now, emit: vi.fn(), refresh: async () => undefined };
    const other = await createFederationGrantStore(database, ports);
    const grants = await createFederationGrantStore(database, {
      ...ports,
      refresh: async () => {
        await other.purgeHost('home');
        return { token: 'stale', expiresAt: now + 60_000 };
      },
    });
    await grants.save('root/work', grant(now));
    expect(await grants.under('root')).toEqual(['root/work']);
    expect(await grants.token('root/work')).toBeUndefined();
    expect(await grants.read('root/work')).toBeUndefined();
    await createFederationAdmissions(database, { hostId: 'home', now: () => now, admit: async () => 'session' });
  }
  it('borrows all stores without DDL or closing and rejects stale refresh after host purge', async () => {
    const raw = fromSqliteDatabase(await open());
    const db = await createTestPoDb(raw);
    const ns = db.namespace(contribution.prefix, { ownerPackage: contribution.ownerPackage });
    await ns.migrate(contribution.migrations, models);
    const database = scopedNamespace(ns);
    const tables = await raw.all<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE ? AND name NOT LIKE '%_migrations%'",
      contribution.prefix + '_%',
    );
    expect(tables.map((row) => row.name).sort()).toEqual(
      [
        'admissions',
        'authority',
        'consent',
        'feed',
        'host_pair_grants',
        'provider_consents',
        'replay',
        'shares',
        'work',
      ].map((name) => contribution.prefix + '_' + name),
    );
    const exec = vi.spyOn(raw, 'exec');
    const close = vi.spyOn(raw, 'close');
    await exerciseStores(database);
    expect(exec).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

describe('durable federation admission', () => {
  it('refuses replay after SQLite is closed and reopened, then purges only expired nonces', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-federation-'));
    directories.push(directory);
    const file = path.join(directory, 'replay.sqlite');
    const database = await open(file);
    const replay = await createFederationReplayStore(database);
    expect(await replay.admit('scope', 'nonce', 60_000, 1000)).toBe(true);
    expect(await replay.admit('scope', 'nonce', 60_000, 1000)).toBe(false);
    await database.close();
    databases.splice(databases.indexOf(database), 1);
    const restarted = await open(file);
    const restored = await createFederationReplayStore(restarted);
    expect(await restored.admit('scope', 'nonce', 60_000, 1000)).toBe(false);
    expect(await restored.admit('scope', 'nonce', 60_000, 60_000)).toBe(false);
    expect(await restored.admit('scope', 'nonce', 120_000, 60_001)).toBe(true);
    expect(await restored.admit('other', 'nonce', 120_000, 60_001)).toBe(true);
    expect(await restored.admit('scope', 'too-long', 999_999, 60_001)).toBe(false);
  });
  it('atomically admits a nonce only once under concurrent attempts', async () => {
    const replay = await createFederationReplayStore(await open());
    expect(
      (await Promise.all(Array.from({ length: 10 }, () => replay.admit('scope', 'same', 60_000, 1000)))).filter(
        Boolean,
      ),
    ).toHaveLength(1);
  });
  it('persists feed cursors and recovery epochs through reconstruction, isolated by issuer', async () => {
    const database = await open();
    const first = await createFederationFeedStore(database);
    await first.saveFeed(person.issuer, {
      cursor: 3,
      syncedAt: 1000,
      records: [{ sequence: 3, subject: person.subject, deviceId: null, createdAt: 1000, epoch: 2 }],
    });
    const restored = await createFederationFeedStore(database);
    expect((await restored.feed(person.issuer)).records[0].epoch).toBe(2);
    expect(await restored.feed('https://other.example')).toEqual({ cursor: 0, records: [] });
  });
});

describe('home-host sharing and provider consent', () => {
  it('refuses unshared work and checks changed records on every request', async () => {
    const access = await createFederationHomeAccess(await open());
    expect(await access.permits(caller, 'workspace', 'view', 'get')).toBe(false);
    await access.share('workspace', person, ['view']);
    expect(await access.permits(caller, 'workspace', 'view', 'get')).toBe(true);
    expect(await access.permits(caller, 'workspace', 'run', 'run')).toBe(false);
    expect(
      await access.permits(
        { ...caller, principal: { ...person, issuer: 'https://other.example' } },
        'workspace',
        'view',
        'get',
      ),
    ).toBe(false);
    await access.share('workspace', person, []);
    expect(await access.permits(caller, 'workspace', 'view', 'get')).toBe(false);
  });
  it('requires provider consent in addition to C5, never silently accepts unknown constraints', async () => {
    const access = await createFederationHomeAccess(await open());
    const g = grant(1000).payload;
    const delegated = { ...caller, via: { callingHostId: 'caller', grantId: 'grant' } };
    await access.share('workspace', person, ['run']);
    expect(await access.permits(delegated, 'workspace', 'run', 'run', g)).toBe(false);
    await access.consent('workspace', person, 'caller', ['run']);
    expect(await access.permits(delegated, 'workspace', 'run', 'run', g)).toBe(true);
    expect(await access.permits(delegated, 'workspace', 'run', 'run', { ...g, constraints: { unknown: true } })).toBe(
      false,
    );
    await access.consent('workspace', person, 'caller', []);
    expect(await access.permits(delegated, 'workspace', 'run', 'run', g)).toBe(false);
  });
});

describe('calling-host delegated refresh', () => {
  it('finds only the named work and its descendants and removes only the requested grant', async () => {
    const now = 1000;
    const store = await createFederationGrantStore(await open(), {
      now: () => now,
      refresh: vi.fn(),
      emit: vi.fn(),
    });
    const signed = grant(now);
    for (const id of ['work', 'work/child', 'workspace']) await store.save(id, signed);

    expect(await store.under('work')).toEqual(['work', 'work/child']);
    await store.remove('work');
    expect(await store.under('work')).toEqual(['work/child']);
    expect(await store.read('workspace')).toBeDefined();
  });

  it('pauses on revoked-device refusal at next refresh; pause survives reconstruction and local work is untouched', async () => {
    let now = 1_000_000;
    let revoked = false;
    const database = await open();
    const emit = vi.fn();
    const refresh = vi.fn(async () => (revoked ? undefined : { token: 'delegated', expiresAt: now + 3600_000 }));
    const ports = { now: () => now, refresh, emit };
    const store = await createFederationGrantStore(database, ports);
    await store.save('cross-host', grant(now));
    expect(await store.token('cross-host')).toBe('delegated');
    revoked = true;
    expect(await store.token('cross-host')).toBe('delegated');
    now += 3600_000 - 30_000 + 1;
    expect(await store.token('cross-host')).toBeUndefined();
    expect(emit).toHaveBeenCalledWith({
      type: 'po/federation/work-paused',
      workId: 'cross-host',
      grantId: 'grant',
      reason: 'refresh-refused',
    });
    const restarted = await createFederationGrantStore(database, ports);
    expect((await restarted.read('cross-host'))?.paused).toBe(true);
    expect(await restarted.token('cross-host')).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(await restarted.read('local')).toBeUndefined();
  });
  it('refuses expired grants without refresh and renews only via new consent', async () => {
    let now = 1_000_000;
    const emit = vi.fn();
    const refresh = vi.fn(async () => ({ token: 'delegated', expiresAt: now + 3600_000 }));
    const store = await createFederationGrantStore(await open(), { now: () => now, refresh, emit });
    const g = grant(now);
    await store.save('work', g);
    expect(store.needsRenewal(g)).toBe(false);
    now = g.payload.expiresAt - 7 * 86400_000;
    expect(store.needsRenewal(g)).toBe(true);
    now = g.payload.expiresAt - 30_000 + 1;
    expect(await store.token('work')).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ reason: 'grant-expired' }));
    await store.save('work', grant(now));
    expect(await store.token('work')).toBe('delegated');
  });
  it('lists work beneath an id, removes one entry and purges every grant naming a host', async () => {
    const store = await createFederationGrantStore(await open(), { now: () => 1000, refresh: vi.fn(), emit: vi.fn() });
    const g = grant(1000);
    for (const id of ['run', 'run/child', 'runner']) await store.save(id, g);
    expect(await store.under('run')).toEqual(['run', 'run/child']);
    await store.remove('run/child');
    expect(await store.under('run')).toEqual(['run']);
    await store.purgeHost('elsewhere');
    expect(await store.read('runner')).toBeDefined();
    await store.purgeHost('home');
    expect(await store.under('run')).toEqual([]);
    expect(await store.read('runner')).toBeUndefined();
  });
});

describe('proxy caller federation stamps', () => {
  it('rejects partial or local federation stamps, keeps legacy callers unchanged', () => {
    const headers = new Headers({
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'verified',
    });
    expect(poApiCallerFrom(headers)).toEqual({ locality: 'remote', deviceId: 'paired', stepUp: 'verified' });
    headers.set(PO_API_CALLER_FEDERATION_HEADER, JSON.stringify({ principal: person }));
    expect(poApiCallerFrom(headers)).toBeUndefined();
    headers.set(
      PO_API_CALLER_FEDERATION_HEADER,
      JSON.stringify({ ...caller, via: { callingHostId: 'calling', grantId: 'grant' } }),
    );
    expect(poApiCallerFrom(headers)).toMatchObject({ ...caller, via: { callingHostId: 'calling', grantId: 'grant' } });
    headers.set('x-po-api-caller-locality', 'local');
    headers.delete('x-po-api-caller-device-id');
    headers.set('x-po-api-caller-step-up', 'not-required');
    expect(poApiCallerFrom(headers)).toBeUndefined();
  });
});

describe('C8 partial results and host admissions', () => {
  it.each([1, 10, 50])(
    'benchmarks federation reads at concurrency %i',
    async (concurrency) => {
      const { federationPartialResults } = await import('../../../src/services/federationAccess');
      const benchmark = process.env.PO_BENCH === '1';
      const rounds = benchmark ? 20 : 1;
      const samples: number[] = [];
      let calls = 0;
      let active = 0;
      let peak = 0;
      const hosts = Array.from({ length: 24 }, (_, i) => String(i));
      const request = async (host: string) => {
        calls++;
        peak = Math.max(peak, ++active);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return Response.json([host]);
        } finally {
          active--;
        }
      };
      const initialHeap = process.memoryUsage().heapUsed;
      let peakHeap = initialHeap;
      let elapsed = 0;
      for (let round = 0; round < rounds; round++) {
        const start = performance.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const before = performance.now();
            const items = await federationPartialResults<string>({
              hosts: [...hosts, hosts[0]],
              write: false,
              request,
              now: Date.now,
            });
            samples.push(performance.now() - before);
            return items.map((item) => item.items[0]);
          }),
        );
        elapsed += performance.now() - start;
        peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
        for (const result of results) expect(result).toEqual(hosts);
      }
      expect(calls).toBe(samples.length * hosts.length);
      expect(active).toBe(0);
      samples.sort((a, b) => a - b);
      if (benchmark)
        console.log(
          'PO_BENCH ' +
            JSON.stringify({
              name: 'federation',
              concurrency,
              rounds,
              calls,
              peak,
              remaining: active,
              medianMs: samples[Math.ceil(samples.length / 2) - 1],
              p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
              requestsPerSecond: (samples.length * 1000) / elapsed,
              sampledHeapGrowthBytes: peakHeap - initialHeap,
            }),
        );
    },
    60000,
  );
  it('retains ok, unavailable and denied provenance without dropping an offline provider', async () => {
    const { federationPartialResults } = await import('../../../src/services/federationAccess');
    expect(
      await federationPartialResults({
        hosts: ['ok', 'offline', 'denied'],
        write: false,
        now: () => 1000,
        request: async (host) => {
          if (host === 'offline') throw new Error('offline');
          return host === 'denied' ? new Response(null, { status: 403 }) : Response.json({ events: [{ id: 'event' }] });
        },
      }),
    ).toEqual([
      { hostId: 'ok', fetchedAt: 1000, status: 'ok', items: [{ id: 'event' }] },
      { hostId: 'offline', fetchedAt: 1000, status: 'unavailable', items: [], message: 'Host unreachable' },
      { hostId: 'denied', fetchedAt: 1000, status: 'denied', items: [] },
    ]);
  });
  it('sends a write only to the named destination, even if not in the read hosts', async () => {
    const { federationPartialResults } = await import('../../../src/services/federationAccess');
    const request = vi.fn(async () => new Response(null, { status: 503 }));
    await federationPartialResults({
      hosts: ['other'],
      write: true,
      destinationHostId: 'offline',
      now: () => 0,
      request,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith('offline');
    await expect(federationPartialResults({ hosts: ['other'], write: true, now: () => 0, request })).rejects.toThrow(
      'destinationHostId',
    );
  });
  it('durably admits duplicate fires once, including concurrent duplicates, and refuses another destination', async () => {
    const database = await open();
    const admit = vi.fn(async () => 'session');
    const ports = { hostId: 'home', now: () => 1000, admit };
    const first = await createFederationAdmissions(database, ports);
    const fire = {
      record: { hostId: 'record-home', recordId: 'event' },
      occurrenceId: 'occurrence',
      destinationHostId: 'home',
      workspaceId: 'workspace',
      title: 'title',
      prompt: 'prompt',
      actionDigest: 'digest',
    };
    const receipts = await Promise.all([first.fire(fire), first.fire(fire)]);
    expect(receipts.map((r) => r.firstAdmission)).toEqual([true, false]);
    expect(receipts[0].receiptId).toBe(receipts[1].receiptId);
    expect(admit).toHaveBeenCalledOnce();
    const restored = await createFederationAdmissions(database, ports);
    expect((await restored.fire(fire)).firstAdmission).toBe(false);
    await expect(restored.fire({ ...fire, destinationHostId: 'other' })).rejects.toThrow('destination');
    expect(admit).toHaveBeenCalledOnce();
    admit.mockRejectedValueOnce(new Error('lost response'));
    const uncertain = { ...fire, occurrenceId: 'uncertain' };
    await expect(first.fire(uncertain)).rejects.toThrow('lost response');
    await expect(restored.fire(uncertain)).rejects.toThrow('unresolved');
    expect(admit).toHaveBeenCalledTimes(2);
  });
});

it.each([-1, 0, 1])('strictly bounds delegated use at the grant deadline (%s ms)', async (offset) => {
  let now = 1_000_000;
  const g = grant(now);
  g.payload.expiresAt = now + 120_000;
  const refresh = vi.fn(async () => ({ token: 'overlong-delegated', expiresAt: now + 3600_000 }));
  const store = await createFederationGrantStore(await open(), { now: () => now, refresh, emit: vi.fn() });
  await store.save('work', g);
  expect(await store.token('work')).toBe('overlong-delegated');
  expect((await store.read('work'))?.tokenExpiresAt).toBe(g.payload.expiresAt);
  now = g.payload.expiresAt - 30_000 + offset;
  expect(await store.token('work')).toBe(offset < 0 ? 'overlong-delegated' : undefined);
  expect(refresh).toHaveBeenCalledOnce();
});

it('releases the mutation permit after failure and rechecks enrollment for cached tokens', async () => {
  const refresh = vi.fn(async () => ({ token: 'delegated', expiresAt: 3600000 }));
  let current = false;
  const store = await createFederationGrantStore(await open(), {
    now: () => 1000,
    current: () => current,
    refresh,
    emit: vi.fn(),
  });
  await expect(store.save('work', grant(1000))).rejects.toThrow('Grant enrollment removed');
  current = true;
  await store.save('work', grant(1000));
  expect(await Promise.all([store.token('work'), store.token('work')])).toEqual(['delegated', 'delegated']);
  expect(refresh).toHaveBeenCalledOnce();
  current = false;
  expect(await store.token('work')).toBeUndefined();
  expect(await store.read('work')).toBeUndefined();
});

it('bounds reads, reuses a free slot and preserves order across malformed responses', async () => {
  const { federationPartialResults } = await import('../../../src/services/federationAccess');
  const hosts = Array.from({ length: 9 }, (_, index) => String(index));
  const started: string[] = [];
  const pending: ((response: Response) => void)[] = [];
  const results = federationPartialResults({
    hosts: [...hosts, '0'],
    write: false,
    now: () => 1000,
    request(host) {
      started.push(host);
      return new Promise<Response>((resolve) => {
        pending[Number(host)] = resolve;
      });
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(started).toEqual(hosts.slice(0, 8));
  pending[3](new Response('invalid'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(started).toEqual(hosts);
  for (const provider of pending) provider(Response.json([]));
  const rows = await results;
  expect(rows.map((row) => row.hostId)).toEqual(hosts);
  expect(rows[3]).toMatchObject({ status: 'error', message: 'Invalid provider response' });
});

it('does not schedule queued hosts after read cancellation', async () => {
  const { federationPartialResults } = await import('../../../src/services/federationAccess');
  const controller = new AbortController();
  const request = vi.fn(
    () =>
      new Promise<Response>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  );
  const results = federationPartialResults({
    hosts: Array.from({ length: 20 }, (_, index) => String(index)),
    write: false,
    signal: controller.signal,
    now: () => 1000,
    request,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(results).rejects.toBeDefined();
  expect(request).toHaveBeenCalledTimes(8);
});
