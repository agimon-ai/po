import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, FiberSet, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPeerInboxRegistry } from '../src/services/peerInbox';
import { createPeerInboxApi, makePeerPollScheduler } from '../src/services/peerInboxApi';
import {
  createPeerCommunication,
  createPeerSendBudget,
  createPeerReplayGuardAsync,
  peerRequestHeaders,
  readSessionPeerConfigAsync,
  sessionPeerConfigPath,
  type SessionPeer,
} from '../src/services/peerTransport';
import { createSessionPeers } from '../src/services/sessionPeers';
import { replayDatabase } from './replayDatabase';

const testPath = createNodePlatform().path;

const platform = createNodePlatform();
const fileSystem = platform.env(process.cwd());
const databases: Awaited<ReturnType<typeof replayDatabase>>[] = [];
async function openDatabase(directory = home()) {
  const database = await replayDatabase(path.join(directory, 'central.sqlite'));
  databases.push(database);
  return database;
}

async function startInbox(homeDirectory: string, inboxes = createPeerInboxRegistry()) {
  return createPeerInboxApi({
    path: testPath,
    inboxes,
    invocation: { runExit: Effect.runPromiseExit },
    fs: fileSystem,
    database: await openDatabase(homeDirectory),
    hostCrypto: platform.hostCrypto,
  }).start({ scope: 'host', homeDirectory, onNotice: () => undefined });
}

/** Reads peer config via the async API against the home directory. */
async function readBoth(directory: string) {
  return readSessionPeerConfigAsync(
    testPath,
    fileSystem,
    directory,
    BACKGROUND_CONTEXT,
    undefined,
    platform.hostProcess,
  );
}

describe('peer announcement lifecycle', () => {
  it('drains admitted requests once without closing the host database', async () => {
    const directory = home();
    const database = await openDatabase(directory);
    const close = vi.spyOn(database, 'close');
    const api = createPeerInboxApi({
      path: testPath,
      inboxes: createPeerInboxRegistry(),
      invocation: { runExit: Effect.runPromiseExit },
      fs: fileSystem,
      database,
      hostCrypto: platform.hostCrypto,
    }).start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined });
    const request = () => new Request('https://localhost/inbox', { method: 'POST' });
    const pending = request();
    let started!: () => void;
    let finish!: (body: string) => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const body = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(pending, 'text').mockImplementation(() => {
      started();
      return body;
    });
    const admitted = api.fetch(pending);
    await reading;
    const closing = api.close();
    expect(api.close()).toBe(closing);
    expect((await api.fetch(request())).status).toBe(503);
    expect(close).not.toHaveBeenCalled();
    finish('{}');
    await admitted;
    await Promise.resolve(closing);
    expect(close).not.toHaveBeenCalled();
  });

  it('does not poll on hosts without an origin capability', async () => {
    const peers = await createSessionPeers({ path: testPath, fs: fileSystem, homeDirectory: home() });
    const schedulePoll = vi.fn();
    const api = createPeerInboxApi({
      path: testPath,
      inboxes: createPeerInboxRegistry(),
      invocation: { runExit: Effect.runPromiseExit },
      fs: fileSystem,
      database: await openDatabase(),
      hostCrypto: platform.hostCrypto,
      peers,
      schedulePoll,
    }).start({
      scope: 'host',
      onNotice: () => undefined,
    });
    try {
      expect(schedulePoll).not.toHaveBeenCalled();
    } finally {
      await Promise.resolve(api.close());
    }
  });

  it('interrupts scheduled announcements when ingress closes', async () => {
    const peers = await createSessionPeers({ path: testPath, fs: fileSystem, homeDirectory: home() });
    const lifetime = Scope.makeUnsafe();
    const schedulePoll = vi.fn(Effect.runSync(makePeerPollScheduler.pipe(Scope.provide(lifetime))));
    const api = createPeerInboxApi({
      path: testPath,
      inboxes: createPeerInboxRegistry(),
      invocation: { runExit: Effect.runPromiseExit },
      fs: fileSystem,
      database: await openDatabase(),
      hostCrypto: platform.hostCrypto,
      peers,
      origin: () => undefined,
      schedulePoll,
    }).start({ scope: 'host', onNotice: () => undefined });
    try {
      expect(schedulePoll).toHaveBeenCalledOnce();
      await Promise.resolve(api.close());
      expect(schedulePoll.mock.results[0]?.value.pollUnsafe()).toBeDefined();
      expect((await api.fetch(new Request('https://localhost/links'))).status).toBe(503);
    } finally {
      await Promise.resolve(api.close());
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    }
  });
});

const directories: string[] = [];

function home(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-peer-'));
  directories.push(directory);
  return directory;
}

function writeConfig(directory: string, value: unknown): void {
  const file = sessionPeerConfigPath(testPath, directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

const peer: SessionPeer = {
  hostId: 'remote-host',
  url: 'https://remote.example.test/tunnel/',
  secret: 'peer-secret-with-at-least-thirty-two-characters',
  allowedSessionIds: ['target-session'],
  allowedVoiceSessionIds: ['voice-session'],
};

function config(): object {
  return { version: 1, hostId: 'local-host', peers: [peer] };
}

afterEach(async () => {
  for (const database of databases.splice(0)) await database.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('paired Session peer transport', () => {
  it('fails closed for malformed config and non-HTTPS tunnels', async () => {
    const directory = home();
    expect(await readBoth(directory)).toBeUndefined();
    writeConfig(directory, {
      version: 1,
      hostId: 'local-host',
      peers: [{ ...peer, url: 'http://remote.example.test' }],
    });
    expect(await readBoth(directory)).toBeUndefined();
    writeConfig(directory, config());
    expect(await readBoth(directory)).toMatchObject({ hostId: 'local-host', peers: [peer] });
    for (const mode of [0o644, 0o640, 0o604, 0o610, 0o601]) {
      fs.chmodSync(sessionPeerConfigPath(testPath, directory), mode);
      expect(await readBoth(directory)).toBeUndefined();
    }
    fs.chmodSync(sessionPeerConfigPath(testPath, directory), 0o600);
    writeConfig(directory, { version: 1, hostId: 'local-host', peers: [{ ...peer, allowedSessionIds: [] }] });
    expect((await readBoth(directory))?.peers[0]?.allowedSessionIds).toEqual([]);
  });

  it('limits each peer without evicting live signatures, prunes 100 at a time and honors sender skew', async () => {
    const db = await openDatabase();
    const guard = await createPeerReplayGuardAsync(db);
    const request = (signature: string, host = 'remote-host') =>
      new Request('http://po.local/inbox', {
        headers: {
          'x-po-session-signature': signature,
          'x-po-session-peer': host,
          'x-po-session-timestamp': '1300000',
        },
      });
    await db.raw.exec(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO ${db.prefix}_replays(signature,host_id,expires_at) SELECT 'live'||i,'remote-host',1000000 FROM n`,
    );
    expect(await guard.admitResult(request('new'), 1000000)).toBe('capacity_exceeded');
    expect(await guard.admitResult(request('live1'), 1000000)).toBe('replayed');
    expect(await guard.admitResult(request('other', 'second'), 1000000)).toBe('accepted');
    expect(await guard.admitResult(request('new'), 1000001)).toBe('accepted');
    expect(await db.raw.get(`SELECT expires_at FROM ${db.prefix}_replays WHERE signature='new'`)).toEqual({
      expires_at: 1600000,
    });
    expect(await db.raw.get(`SELECT COUNT(*) AS total FROM ${db.prefix}_replays`)).toEqual({ total: 902 });
    expect(await db.raw.get(`SELECT total FROM ${db.prefix}_replay_meta`)).toEqual({ total: 902 });
    expect(await guard.admitResult(request('new'), 1600000)).toBe('replayed');
  });

  it('returns retryable overload at the host backstop before delivering', async () => {
    const directory = home();
    writeConfig(directory, config());
    const db = await openDatabase(directory);
    await db.raw.exec(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO ${db.prefix}_replays(signature,host_id,expires_at) SELECT 'live'||i,'other'||(i%10),4500000000000 FROM n`,
    );
    const api = await startInbox(directory);
    try {
      const body = JSON.stringify({
        sourceSessionId: 'source-session',
        targetSessionId: 'target-session',
        type: 'po/session-delivery/envelope',
        payload: { deliveryId: 'overload' },
      });
      const response = await api.fetch(
        new Request('http://po.local/inbox', {
          method: 'POST',
          body,
          headers: peerRequestHeaders('remote-host', peer, 'POST', '/inbox', body, undefined, platform.hostCrypto),
        }),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
      expect(await db.raw.get(`SELECT COUNT(*) AS total FROM ${db.prefix}_replays`)).toEqual({
        total: 10000,
      });
    } finally {
      api.close();
    }
  });

  it('atomically rejects duplicates across guards and restarts until strictly past expiry', async () => {
    const file = path.join(home(), 'central.sqlite');
    const database = await replayDatabase(file);
    const request = new Request('http://po.local/inbox', { headers: { 'x-po-session-signature': 'first' } });
    const now = 1_000_000;
    try {
      const first = await createPeerReplayGuardAsync(database);
      const second = await createPeerReplayGuardAsync(database);
      expect(await first.admit(new Request(request.url), now)).toBe(false);
      const results = await Promise.all([first.admit(request, now), second.admit(request, now)]);
      expect(results.sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
    } finally {
      await database.close();
    }
    const reopened = await replayDatabase(file);
    databases.push(reopened);
    const guard = await createPeerReplayGuardAsync(reopened);
    expect(await guard.admit(request, now + 300_000)).toBe(false);
    expect(await guard.admit(request, now + 300_001)).toBe(true);
  });

  it('fails closed on storage errors and can retry the signature after recovery', async () => {
    const database = await openDatabase();
    const guard = await createPeerReplayGuardAsync(database);
    const request = new Request('http://po.local/inbox', { headers: { 'x-po-session-signature': 'retry' } });
    vi.spyOn(database, 'transaction').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(guard.admit(request)).rejects.toThrow('storage unavailable');
    expect(await guard.admit(request)).toBe(true);
    expect(await guard.admit(request)).toBe(false);
  });

  it('isolates equal ids, rejects children and fences stale cleanup even with the same callback', async () => {
    let live = true;
    const a = createPeerInboxRegistry('same', () => live);
    const b = createPeerInboxRegistry('same');
    const one = vi.fn(async () => 'accepted' as const);
    const two = vi.fn(async () => 'admitted' as const);
    const stale = a.register('same', one);
    a.register('same', one);
    a.register('child', one);
    b.register('same', two);
    stale();
    await expect(a.deliver('child', 'peer', 'kind', {})).resolves.toBeUndefined();
    await expect(a.deliver('same', 'peer', 'kind', {})).resolves.toBe('accepted');
    live = false;
    await expect(a.deliver('same', 'peer', 'kind', {})).resolves.toBeUndefined();
    a.close();
    live = true;
    a.register('same', one);
    await expect(a.deliver('same', 'peer', 'kind', {})).resolves.toBeUndefined();
    await expect(b.deliver('same', 'peer', 'kind', {})).resolves.toBe('admitted');
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
  });

  it('lets a restarted session replace a stale inbox that an older unregister cannot remove', async () => {
    const inboxes = createPeerInboxRegistry('restarted');
    const stale = vi.fn(async () => 'accepted' as const);
    const fresh = vi.fn(async () => 'admitted' as const);
    const unregisterStale = inboxes.register('restarted', stale);
    const unregisterFresh = inboxes.register('restarted', fresh);
    unregisterStale();
    await expect(inboxes.deliver('restarted', 'peer', 'kind', {})).resolves.toBe('admitted');
    expect(stale).not.toHaveBeenCalled();
    unregisterFresh();
    await expect(inboxes.deliver('restarted', 'peer', 'kind', {})).resolves.toBeUndefined();
  });

  it('authenticates HMAC envelopes and enforces explicit target grants', async () => {
    const directory = home();
    writeConfig(directory, config());
    const inboxes = createPeerInboxRegistry('target-session');
    const api = await startInbox(directory, inboxes);
    const received = vi.fn(async () => 'accepted' as const);
    const unregister = inboxes.register('target-session', received);
    const body = JSON.stringify({
      sourceSessionId: 'source-session',
      targetSessionId: 'target-session',
      type: 'po/session-delivery/envelope',
      payload: { deliveryId: 'delivery-1' },
    });
    const headers = peerRequestHeaders('remote-host', peer, 'POST', '/inbox', body, undefined, platform.hostCrypto);
    const request = new Request('http://po.local/inbox', {
      method: 'POST',
      headers,
      body,
    });

    await expect(api.fetch(request)).resolves.toMatchObject({ status: 202 });
    expect(received).toHaveBeenCalledWith('peer/remote-host/source-session', 'po/session-delivery/envelope', {
      deliveryId: 'delivery-1',
    });
    expect((await api.fetch(new Request('http://po.local/inbox', { method: 'POST', headers, body }))).status).toBe(409);
    await Promise.resolve(api.close());
    const restarted = await startInbox(directory);
    expect(
      (await restarted.fetch(new Request('http://po.local/inbox', { method: 'POST', headers, body }))).status,
    ).toBe(409);
    unregister();

    const forbiddenBody = JSON.stringify({ ...JSON.parse(body), targetSessionId: 'ungranted-session' });
    const forbidden = new Request('http://po.local/inbox', {
      method: 'POST',
      headers: peerRequestHeaders('remote-host', peer, 'POST', '/inbox', forbiddenBody, undefined, platform.hostCrypto),
      body: forbiddenBody,
    });
    expect((await restarted.fetch(forbidden)).status).toBe(403);
    await Promise.resolve(restarted.close());
  });

  it('rejects a grant revoked while an authenticated request body is pending', async () => {
    const directory = home();
    writeConfig(directory, config());
    const peers = await createSessionPeers({ path: testPath, fs: fileSystem, homeDirectory: directory });
    const inboxes = createPeerInboxRegistry('target-session');
    const receive = vi.fn(async () => 'accepted' as const);
    inboxes.register('target-session', receive);
    const handler = createPeerInboxApi({
      path: testPath,
      inboxes,
      peers,
      fs: fileSystem,
      database: await openDatabase(directory),
      hostCrypto: platform.hostCrypto,
      invocation: { runExit: Effect.runPromiseExit },
    }).start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined });
    const body = JSON.stringify({
      sourceSessionId: 'source',
      targetSessionId: 'target-session',
      type: 'po/session-delivery/envelope',
      payload: {},
    });
    const request = new Request('http://po.local/inbox', {
      method: 'POST',
      body,
      headers: peerRequestHeaders(peer.hostId, peer, 'POST', '/inbox', body, undefined, platform.hostCrypto),
    });
    vi.spyOn(request, 'text').mockImplementation(async () => {
      await peers.unlink(peer.hostId);
      return body;
    });
    try {
      expect((await handler.fetch(request)).status).toBe(403);
      expect(receive).not.toHaveBeenCalled();
    } finally {
      await Promise.resolve(handler.close());
      await peers.close();
    }
  });

  it('rejects tampered and expired peer requests', async () => {
    const directory = home();
    writeConfig(directory, config());
    const api = await startInbox(directory);
    const body = JSON.stringify({
      sourceSessionId: 'source-session',
      targetSessionId: 'target-session',
      type: 'po/session-delivery/envelope',
      payload: {},
    });
    const headers = peerRequestHeaders(
      'remote-host',
      peer,
      'POST',
      '/inbox',
      body,
      Date.now() - 6 * 60_000,
      platform.hostCrypto,
    );
    expect((await api.fetch(new Request('http://po.local/inbox', { method: 'POST', headers, body }))).status).toBe(401);
    headers.set('x-po-session-signature', 'tampered');
    expect((await api.fetch(new Request('http://po.local/inbox', { method: 'POST', headers, body }))).status).toBe(401);
    await Promise.resolve(api.close());
  });

  it('bounds offline sends across sessions, interrupts queued work and drains durable retries once', async () => {
    const peers = Array.from({ length: 20 }, (_, i) => ({ ...peer, hostId: `host-${i}` }));
    const lifetime = Scope.makeUnsafe();
    const run = Effect.runSync(FiberSet.makeRuntime().pipe(Scope.provide(lifetime)));
    const scheduled = vi.fn((work: Effect.Effect<void>) => run(work));
    const started = vi.fn();
    const aborted = vi.fn();
    const accepted: string[] = [];
    let offline = true;
    const budget = createPeerSendBudget();
    const endpoint = (sessionId: string) =>
      createPeerCommunication({
        budget,
        runSend: scheduled,
        config: { version: 1, hostId: 'local', peers },
        hostCrypto: platform.hostCrypto,
        local: {
          sessionId,
          publish: () => false,
          subscribe: () => () => undefined,
          onPeerReady: () => () => undefined,
          close: vi.fn(),
        },
        fetch: async (_, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected serialized peer envelope');
          const { payload } = JSON.parse(init.body) as { payload: { deliveryId: string } };
          started(payload.deliveryId);
          if (offline)
            return new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener('abort', () => {
                aborted();
                reject(new Error('aborted'));
              }),
            );
          accepted.push(payload.deliveryId);
          return new Response(null, { status: 202 });
        },
      });
    const a = endpoint('a');
    const b = endpoint('b');
    const publish = (sender: typeof a, id: number) =>
      sender.publish(`peer/host-${Math.floor(id / 2) % peers.length}/target-session`, 'po/session-delivery/envelope', {
        deliveryId: String(id),
      });
    try {
      for (let i = 0; i < 10_000; i++) {
        expect(publish(a, i)).toBe(i < 16);
        if (i < 16) expect(publish(a, i)).toBe(true);
        if (i === 1) expect(publish(b, 0)).toBe(false);
      }
      expect(scheduled).toHaveBeenCalledTimes(16);
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(8));
      a.close();
      await vi.waitFor(() => expect(aborted).toHaveBeenCalledTimes(8));
      expect(started).toHaveBeenCalledTimes(8);
      expect(publish(a, 0)).toBe(false);
      offline = false;
      // Reopen the sender and replay the unsettled IDs as the durable outbox does.
      const reopened = endpoint('a');
      const ids = Array.from({ length: 80 }, (_, i) => String(i));
      await vi.waitFor(
        () => {
          for (const id of ids) if (!accepted.includes(id)) publish(reopened, Number(id));
          expect(accepted).toHaveLength(ids.length);
        },
        { interval: 10 },
      );
      expect(accepted.sort()).toEqual(ids.sort());
    } finally {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    }
  });

  it('posts remote references without treating an unknown host as local', async () => {
    const directory = home();
    writeConfig(directory, config());
    const local = {
      sessionId: 'source-session',
      publish: vi.fn(() => true),
      subscribe: vi.fn(() => () => undefined),
      onPeerReady: vi.fn(() => () => undefined),
      close: vi.fn(),
    };
    const fetch = vi.fn<
      (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => Promise<Response>
    >(async () => new Response(null, { status: 202 }));
    const communication = createPeerCommunication({
      runSend: Effect.runFork,
      local,
      config: await readSessionPeerConfigAsync(testPath, fileSystem, directory, BACKGROUND_CONTEXT),
      hostCrypto: platform.hostCrypto,
      fetch,
    });

    expect(
      communication.publish('peer/remote-host/target-session', 'po/session-delivery/envelope', { id: 'one' }),
    ).toBe(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const [request] = fetch.mock.calls[0] ?? [];
    expect(request).toBeInstanceOf(URL);
    if (!(request instanceof URL)) throw new Error('Peer transport did not publish to a URL.');
    expect(request.href).toBe('https://remote.example.test/api/plugins/session-peer/inbox');
    expect(communication.publish('peer/remote-host/ungranted-session', 'po/session-delivery/envelope', {})).toBe(false);
    expect(communication.publish('peer/missing/target-session', 'po/session-delivery/envelope', {})).toBe(false);
    expect(local.publish).not.toHaveBeenCalled();
  });
});

it('rolls back replay insertion when the capacity update fails', async () => {
  const db = await openDatabase();
  const guard = await createPeerReplayGuardAsync(db);
  const request = new Request('https://po.local/inbox', { headers: { 'x-po-session-signature': 'atomic' } });
  await db.raw.exec(
    `CREATE TRIGGER abort_meta BEFORE UPDATE ON ${db.prefix}_replay_meta BEGIN SELECT RAISE(ABORT,'abort meta'); END`,
  );
  await expect(guard.admitResult(request, 100)).rejects.toThrow();
  await db.raw.exec('DROP TRIGGER abort_meta');
  expect(await guard.admitResult(request, 100)).toBe('accepted');
});
