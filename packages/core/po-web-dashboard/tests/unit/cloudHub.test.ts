import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLOUD_HUB_SUSTAINED_POLL_FAILURES, createCloudHub, type CloudHubFetch } from '../../src/web/lib/cloudHub';
import { resetDashboardLogLevel, setDashboardLogLevel } from '../../src/web/lib/dashboardLogger';

const HOST = '11111111-1111-4111-8111-111111111111';
const ORIGIN = 'https://cloud.example.com';

function fakeFetch(routes: Record<string, () => Response>) {
  return vi.fn<CloudHubFetch>(async (url) => {
    const route = routes[url.slice(ORIGIN.length)];
    if (!route) return new Response('not found', { status: 404 });
    return route();
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('cloudHub', () => {
  it('lists every workspace and its sessions in the host namespace', async () => {
    const fetch = fakeFetch({
      '/api/workspaces': () =>
        Response.json({ workspaces: [{ id: 'ws-1', name: 'Personal', root: '/workspace/ws-1' }, { bad: true }] }),
      '/api/workspaces/ws-1/sessions': () =>
        Response.json({
          sessions: [
            { id: 's-1', name: 'First', workspaceId: 'ws-1', cwd: '/workspace' },
            { id: 7, name: 'invalid' },
          ],
        }),
    });
    const hub = createCloudHub({ hostId: HOST, origin: `${ORIGIN}/`, fetch });

    await expect(hub.list()).resolves.toEqual({
      workspaces: [{ id: `${HOST}/ws-1`, name: 'Personal', root: '/workspace/ws-1' }],
      sessions: [{ id: `${HOST}/s-1`, name: 'First', workspaceId: `${HOST}/ws-1`, cwd: '/workspace' }],
    });
    expect(fetch).toHaveBeenCalledWith(`${ORIGIN}/api/workspaces`, { method: 'GET' });
  });

  it('fails the whole list when one workspace cannot be read, with the cloud refusal text', async () => {
    const hub = createCloudHub({
      hostId: HOST,
      origin: ORIGIN,
      fetch: fakeFetch({
        '/api/workspaces': () => Response.json({ workspaces: [{ id: 'ws-1', root: '/w' }] }),
        '/api/workspaces/ws-1/sessions': () => new Response('forbidden', { status: 403 }),
      }),
    });
    await expect(hub.list()).rejects.toThrow('forbidden');
  });

  it('creates a session from a qualified workspace id and returns the qualified session id', async () => {
    const fetch = fakeFetch({
      '/api/workspaces/ws-1/sessions': () => Response.json({ sessionId: 's-2' }, { status: 201 }),
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    await expect(hub.createSession(`${HOST}/ws-1`, 'Plan')).resolves.toBe(`${HOST}/s-2`);
    expect(fetch).toHaveBeenCalledWith(`${ORIGIN}/api/workspaces/ws-1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Plan' }),
    });
  });

  it.each([
    { choice: undefined, expectedAudience: 'org', expectedProfile: { scope: 'org', id: 'review', version: 3 } },
    { choice: 'org:review', expectedAudience: 'org', expectedProfile: { scope: 'org', id: 'review', version: 3 } },
    { choice: 'maya', expectedAudience: 'private', expectedProfile: { scope: 'member', id: 'maya' } },
    { choice: null, expectedAudience: 'org', expectedProfile: null },
  ])('binds the reviewed profile and audience to creation for $choice', async ({ choice, ...expected }) => {
    const fetch = fakeFetch({
      '/api/workspaces/ws-1/sessions/preview': () => Response.json(expected),
      '/api/workspaces/ws-1/plugins/profile/launch-profiles': () =>
        Response.json({
          profiles: [
            { name: 'org:review', identity: { name: 'Reviewer' } },
            { name: 'maya', private: true },
          ],
        }),
      '/api/workspaces/ws-1/sessions': () => Response.json({ sessionId: 's-2' }),
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    const preview = await hub.previewSession(HOST + '/ws-1', choice);
    expect(preview.profiles[0]?.displayName).toBe('Reviewer');
    const selector = choice === undefined ? {} : { selection: { profile: choice } };
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body!)).toEqual(selector);
    await expect(hub.createSession('ws-2', undefined, preview)).rejects.toThrow('workspace changed');
    await hub.createSession('ws-1', undefined, preview);
    expect(JSON.parse(fetch.mock.calls[2]![1]!.body!)).toEqual({ ...selector, ...expected });
  });

  it('refuses an inconsistent preview without falling through to create', async () => {
    const fetch = fakeFetch({
      '/api/workspaces/ws-1/sessions/preview': () =>
        Response.json({ expectedAudience: 'private', expectedProfile: null }),
    });
    await expect(createCloudHub({ hostId: HOST, origin: ORIGIN, fetch }).previewSession('ws-1')).rejects.toThrow(
      'invalid audience',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('deletes a session by its qualified ids and surfaces the refusal text', async () => {
    const fetch = fakeFetch({
      '/api/workspaces/ws-1/sessions/s-2': () => new Response(null, { status: 204 }),
      '/api/workspaces/ws-1/sessions/gone': () => new Response('not found', { status: 404 }),
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    await expect(hub.deleteSession(`${HOST}/ws-1`, `${HOST}/s-2`)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith(`${ORIGIN}/api/workspaces/ws-1/sessions/s-2`, { method: 'DELETE' });
    await expect(hub.deleteSession('ws-1', 'gone')).rejects.toThrow('not found');
  });

  it('polls on its interval, reports failures without stopping, and stops cleanly', async () => {
    vi.useFakeTimers();
    let fail = true;
    const fetch = fakeFetch({
      '/api/directory': () =>
        fail ? new Response('down', { status: 503 }) : Response.json({ version: 1, workspaces: [], sessions: [] }),
    });
    const onSnapshot = vi.fn();
    const onError = vi.fn();
    const stop = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch }).poll({
      onSnapshot,
      onError,
      intervalMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(new Error('down'));
    fail = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSnapshot).toHaveBeenCalledWith({ workspaces: [], sessions: [] });
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('lists at once when the host reports a change, once more for one reported mid-round, and unsubscribes on stop', async () => {
    vi.useFakeTimers();
    const fetch = fakeFetch({
      '/api/directory': () => Response.json({ version: 1, workspaces: [], sessions: [] }),
    });
    let refresh: () => void = () => undefined;
    const unsubscribe = vi.fn();
    const stop = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch }).poll({
      onSnapshot: vi.fn(),
      intervalMs: 60_000,
      subscribe(next) {
        refresh = next;
        return unsubscribe;
      },
    });
    // Reported while the first round is still listing: one more round follows it, not two.
    refresh();
    refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    // The interval restarts from the refresh instead of stacking a second timer.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    refresh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('bootstraps in one GET /api/directory round and reuses cached snapshot on 304', async () => {
    let seenIfNoneMatch: string | undefined;
    const fetch = vi.fn<CloudHubFetch>(async (url, init) => {
      expect(url).toBe(`${ORIGIN}/api/directory`);
      seenIfNoneMatch = init?.headers?.['if-none-match'];
      if (seenIfNoneMatch === '"etag-1"') return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
      return Response.json(
        {
          version: 1,
          workspaces: [{ id: 'ws-1', name: 'Personal', root: '/workspace/ws-1' }],
          sessions: [{ id: 's-1', name: 'First', workspaceId: 'ws-1', cwd: '/workspace' }],
        },
        { headers: { etag: '"etag-1"', 'cache-control': 'private, no-store' } },
      );
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    const first = await hub.list();
    expect(first).toEqual({
      workspaces: [{ id: `${HOST}/ws-1`, name: 'Personal', root: '/workspace/ws-1' }],
      sessions: [{ id: `${HOST}/s-1`, name: 'First', workspaceId: `${HOST}/ws-1`, cwd: '/workspace' }],
    });
    const second = await hub.list();
    expect(second).toBe(first);
    expect(seenIfNoneMatch).toBe('"etag-1"');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses on 403 without falling back to legacy routes and respects useDirectory: false', async () => {
    const fetch = fakeFetch({
      '/api/directory': () => new Response('revoked', { status: 403 }),
      '/api/workspaces': () => Response.json({ workspaces: [] }),
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    await expect(hub.list()).rejects.toThrow('revoked');
    expect(fetch).toHaveBeenCalledTimes(1);

    const legacyHub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch, useDirectory: false });
    await expect(legacyHub.list()).resolves.toEqual({ workspaces: [], sessions: [] });
    expect(fetch).toHaveBeenCalledWith(`${ORIGIN}/api/workspaces`, { method: 'GET' });
  });

  it('refetches unconditionally on unexpected 304 and rejects malformed directory payloads', async () => {
    let calls = 0;
    const fetch = vi.fn<CloudHubFetch>(async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 304 });
      if (calls === 2) return Response.json({ version: 1, workspaces: [], sessions: [] });
      return Response.json({ version: 2, workspaces: [], sessions: [] });
    });
    const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
    await expect(hub.list()).resolves.toEqual({ workspaces: [], sessions: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(hub.list()).rejects.toThrow('invalid directory snapshot');
  });

  it('throws on invalid createSession payload, logs transient poll retries at debug, and escalates sustained failures to warn', async () => {
    vi.useFakeTimers();
    setDashboardLogLevel('debug');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let attempt = 0;
      const fetch = vi.fn<CloudHubFetch>(async (url) => {
        if (url.endsWith('/sessions')) return Response.json({ bad: true });
        attempt += 1;
        // Succeed on round 4 so we also verify consecutive failure reset.
        if (attempt === CLOUD_HUB_SUSTAINED_POLL_FAILURES + 1) {
          return Response.json({ version: 1, workspaces: [], sessions: [] });
        }
        return new Response('', { status: 503 });
      });
      const hub = createCloudHub({ hostId: HOST, origin: ORIGIN, fetch });
      await expect(hub.createSession(`${HOST}/ws-1`)).rejects.toThrow('invalid session');

      const stop = hub.poll({ onSnapshot: vi.fn(), intervalMs: 1_000 });
      // Failure 1 (transient -> debug)
      await vi.advanceTimersByTimeAsync(0);
      expect(debug).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();

      // Failure 2 (transient -> debug)
      await vi.advanceTimersByTimeAsync(1_000);
      expect(debug).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();

      // Failure 3 (sustained -> warn)
      await vi.advanceTimersByTimeAsync(1_000);
      expect(debug).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenLastCalledWith(
        'Po Cloud polling failed:',
        expect.objectContaining({ consecutiveFailures: CLOUD_HUB_SUSTAINED_POLL_FAILURES }),
      );

      // Round 4 succeeds -> resets consecutive failure counter
      await vi.advanceTimersByTimeAsync(1_000);
      // Round 5 fails -> back to transient debug, no new warn
      await vi.advanceTimersByTimeAsync(1_000);
      expect(debug).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      debug.mockRestore();
      warn.mockRestore();
      resetDashboardLogLevel();
      vi.useRealTimers();
    }
  });
});
