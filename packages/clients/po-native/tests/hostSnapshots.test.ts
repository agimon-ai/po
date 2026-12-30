import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-file-system', () => ({ File: class {}, Directory: class {}, Paths: {} }));
import {
  createHostSnapshots,
  isDisplayEvent,
  jsonListSnapshots,
  type HostSnapshot,
  type SnapshotStorage,
} from '../src/services/hostSnapshots';

function fixture() {
  const data = new Map<string, string>();
  const storage: SnapshotStorage = {
    read: (key) => data.get(key),
    write: (key, value) => {
      data.set(key, value);
    },
    remove: (prefix) => {
      for (const key of data.keys()) if (key.startsWith(prefix)) data.delete(key);
    },
  };
  return { data, storage, cache: createHostSnapshots(storage) };
}
const host = { id: 'paired-enrollment', person: { issuer: 'https://id.example', subject: 'a' } };
const summary: HostSnapshot = {
  sessions: [
    {
      id: 's',
      workspaceId: 'w',
      name: 'Last known session',
      cwd: '/work',
      createdAt: '2026-01-01',
      updatedAt: '2026-01-02',
      phase: 'turn',
      phaseSince: '2026-01-02',
      attach: 'attached',
      pendingMessageCount: 1,
      everPrompted: true,
      awaitingInput: true,
    },
  ],
  workspaces: [{ id: 'w', root: '/work', name: 'Workspace' }],
};

describe('last-known host snapshots', () => {
  it('retains the internal workspace classification after an offline cold start', () => {
    const { cache, storage } = fixture();
    cache.open(host).write({ ...summary, workspaces: [{ id: 'w', root: '/host/session-workspace', kind: 'session' }] });
    expect(createHostSnapshots(storage).open(host).read()?.workspaces[0]).toEqual({
      id: 'w',
      root: '/host/session-workspace',
      kind: 'session',
      available: false,
    });
  });
  it('isolates issuer, subject, QR and new pairing enrollments', () => {
    const { cache } = fixture();
    cache.open(host).write(summary);
    for (const other of [
      { ...host, person: { ...host.person, subject: 'b' } },
      { ...host, person: { ...host.person, issuer: 'https://other.example' } },
      { id: host.id },
      { ...host, id: 'new-enrollment' },
    ])
      expect(cache.open(other).read()).toBeUndefined();
  });
  it('drops an in-flight write after sign-out and removes every account', async () => {
    const { cache, data } = fixture();
    const lease = cache.open(host);
    lease.write(summary);
    const pending = Promise.resolve().then(() => lease.write(summary));
    cache.purge();
    expect(await pending).toBe(false);
    expect(data.size).toBe(0);
    expect(lease.read()).toBeUndefined();
  });
  it('forget during refresh cannot restore the forgotten host', async () => {
    const { cache } = fixture();
    const lease = cache.open(host);
    const pending = Promise.resolve().then(() => lease.write(summary));
    cache.purgeHost(host);
    expect(await pending).toBe(false);
    expect(cache.open(host).read()).toBeUndefined();
  });
  it('ignores corrupt storage instead of blocking startup', () => {
    const { cache, data } = fixture();
    cache.open(host).write(summary);
    for (const key of data.keys()) data.set(key, '{broken');
    expect(cache.open(host).read()).toBeUndefined();
  });
  it('preserves workflow nesting and completed step visibility across an offline restart', () => {
    const { cache, storage } = fixture();
    const parent = summary.sessions[0]!;
    cache.open(host).write({
      ...summary,
      sessions: [
        parent,
        { ...parent, id: 'flow', parentSessionId: parent.id, sessionProvenance: 'workflow-session' },
        { ...parent, id: 'job', parentSessionId: 'flow', sessionProvenance: 'workflow', dormant: true },
      ],
    });
    const restored = createHostSnapshots(storage).open(host).read();
    expect(restored?.sessions[1]).toMatchObject({ parentSessionId: parent.id, sessionProvenance: 'workflow-session' });
    expect(restored?.sessions[2]).toMatchObject({
      parentSessionId: 'flow',
      sessionProvenance: 'workflow',
      dormant: true,
    });
  });
  it('filters nested assistant metadata on both persistence and recovery', () => {
    const { cache, storage, data } = fixture();
    const marker = { wakePeriodMs: 3600000, token: 'private' };
    const lease = cache.open(host);
    lease.write({ ...summary, sessions: [{ ...summary.sessions[0]!, bot: marker }] });
    const key = [...data.keys()][0]!;
    expect(data.get(key)).not.toContain('private');
    expect(lease.read()?.sessions[0]?.bot).toEqual({ wakePeriodMs: 3600000 });
    for (const [raw, expected] of [
      [marker, { wakePeriodMs: 3600000 }],
      [{ wakePeriodMs: -1, token: 'private' }, {}],
      [[marker], undefined],
    ] as const) {
      storage.write(key, JSON.stringify({ ...summary, sessions: [{ ...summary.sessions[0]!, bot: raw }] }));
      expect(cache.open(host).read()?.sessions[0]?.bot).toEqual(expected);
    }
  });
  it('restores summaries on an offline restart, without running state or arbitrary secrets', () => {
    const { cache, storage, data } = fixture();
    cache.open(host).write({
      ...summary,
      sessions: [
        { ...summary.sessions[0]!, token: 'secret', transcript: 'private' } as HostSnapshot['sessions'][number],
      ],
    });
    const restored = createHostSnapshots(storage).open(host).read();
    expect(restored?.sessions[0]).toMatchObject({
      name: 'Last known session',
      phase: 'idle',
      attach: 'closed',
      awaitingInput: false,
    });
    expect(restored?.workspaces[0]?.available).toBe(false);
    expect([...data.values()].join('')).not.toMatch(/secret|private|transcript|token/u);
  });
});

describe('calendar snapshots over string storage', () => {
  it('stores event arrays as JSON text, which the native file writer requires, and reads them back', () => {
    const { data, storage, cache } = fixture();
    const calendar = jsonListSnapshots(storage, isDisplayEvent);
    const events = [{ id: 'a/1', homeHostId: 'a', title: 'Review' }];
    calendar.write('["https://id.example","a"]/a/range', events);
    expect(typeof data.get('["https://id.example","a"]/a/range')).toBe('string');
    expect(calendar.read('["https://id.example","a"]/a/range')).toEqual(events);
    cache.purge();
    expect(calendar.read('["https://id.example","a"]/a/range')).toBeUndefined();
  });

  it('reads corrupt or unexpected data as no snapshot', () => {
    const { data, storage } = fixture();
    const calendar = jsonListSnapshots(storage, isDisplayEvent);
    data.set('bad', '{not json');
    data.set('object', JSON.stringify({ id: 'a' }));
    data.set('items', JSON.stringify([{ id: 'a' }]));
    for (const key of ['bad', 'object', 'items', 'missing']) expect(calendar.read(key)).toBeUndefined();
  });
});

it('forgetting a computer clears its calendar snapshots too, and only its own', () => {
  const { data, storage, cache } = fixture();
  const person = { issuer: 'https://id.example', subject: 'a' };
  // Keys as po-calendar writes them: account, federation host, then the query context.
  const calendarKey = (hostId: string) =>
    `${JSON.stringify([person.issuer, person.subject, hostId]).slice(0, -1)},"ctx"`;
  storage.write(calendarKey('removed-host'), '[]');
  storage.write(calendarKey('removed-host-2'), '[]');
  storage.write(calendarKey('other-host'), '[]');
  cache.purgeHost({ id: 'pairing', person, federationHostId: 'removed-host' });
  expect([...data.keys()].sort()).toEqual([calendarKey('other-host'), calendarKey('removed-host-2')].sort());
});

it('forgetting an unlinked computer clears the calendar copies kept under its pairing, and only its own', () => {
  const { data, storage, cache } = fixture();
  // Keys as po-calendar's calendarPairingPrefix writes them, then the query context.
  const pairingKey = (hostId: string) => `${JSON.stringify(['pairing', hostId]).slice(0, -1)},"ctx"`;
  storage.write(pairingKey('pair-b'), '[]');
  storage.write(pairingKey('pair-b-2'), '[]');
  cache.purgeHost({ id: 'pair-b' });
  expect([...data.keys()]).toEqual([pairingKey('pair-b-2')]);
});
