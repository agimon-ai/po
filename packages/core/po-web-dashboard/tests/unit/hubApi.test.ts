import { PO_CLOUD_HOST_ID, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { beforeEach as beforeEachApiRoutes } from 'vitest';

import { captureMutationTarget, validateMutationPath } from '../../src/web/lib/hostIdentity';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { STEP_UP_HEADER } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  runWebMutation,
  bindCloudMutationRequest,
  addCoordinator,
  setSessionRole,
  admitWorkspace,
  discoverWorkspaces,
  getWorkspace,
  getWorkspaceCoordination,
  setWorkspaceCoordination,
  setWorkspaceInstructions,
  createSession,
  createProfile,
  createGeneralSessionRequest,
  createWorkspaceSession,
  ensureHomeCoordinator,
  listDirectory,
  listLaunchProfiles,
  listRemovedSessions,
  listSessionHistory,
  listWorkspaceHistory,
  listWorkspaces,
  readDormantActivityRun,
  readDormantTranscriptPage,
  removeWorkspace,
  restartSession,
  moveSession,
  restoreRemovedSession,
  resumeSession,
  resumeWorkspaceSession,
  applySessionRecovery,
  checkSessionRecovery,
  reviveSession,
  lookupSavedPrompt,
  submitSavedPrompt,
  searchDirectories,
  setWorkspaceSandbox,
} from '../../src/web/lib/hubApi';
import { asWorkspace } from '../../src/web/lib/workspaceSummary';
import { applySessionInteractions, markHostAuthOwnerChanged } from '../../src/web/stores/sessionsStore';

// The real step-up runs a WebAuthn ceremony; this one always signs.
vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>();
  return {
    ...actual,
    fetchWithStepUp: (
      input: string,
      init?: RequestInit,
      _assertion?: unknown,
      transport?: typeof actual.browserTransport,
    ) => actual.fetchWithStepUp(input, init, async () => 'an-assertion', transport),
  };
});

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workspace coordination', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const signal = new AbortController().signal;
  it('uses only the named host and preserves its exact quoted precondition', async () => {
    const fallback = vi.fn();
    vi.stubGlobal('fetch', fallback);
    const send = vi
      .fn()
      .mockResolvedValueOnce(respond(403, { error: 'Access denied.' }))
      .mockResolvedValueOnce(respond(412, { error: 'Outcome changed.' }));
    const release = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
    try {
      await expect(getWorkspaceCoordination(hostId, signal)).resolves.toEqual({ coverage: 'denied' });
      await expect(setWorkspaceCoordination(hostId, 'workspace', '"opaque"', null, signal)).resolves.toEqual({
        status: 412,
        error: 'Outcome changed.',
      });
      await expect(setWorkspaceCoordination(hostId, 'workspace', 'unquoted', null, signal)).resolves.toMatchObject({
        status: 412,
      });
      expect(send.mock.calls).toEqual([
        ['/api/workspace-coordination', { cache: 'no-store', signal }],
        [
          '/api/workspaces/workspace',
          {
            method: 'PATCH',
            signal,
            headers: { 'Content-Type': 'application/json', 'If-Match': '"opaque"' },
            body: '{"coordination":null}',
          },
        ],
      ]);
    } finally {
      release();
    }
    await expect(getWorkspaceCoordination(hostId, signal)).resolves.toEqual({ coverage: 'offline' });
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe('coordinator profile creation', () => {
  const input = { alias: 'rhea', displayName: 'Rhea', preset: 'focused' } as const;

  it('posts only profile fields to the global owner API', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(201, { name: input.alias }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(createProfile(input)).resolves.toEqual({ name: input.alias });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/plugins/profile/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  });

  it('uses the captured host and never falls back if it disconnects', async () => {
    const host = '11111111-1111-4111-8111-111111111111';
    const fallback = vi.fn();
    const hostFetch = vi.fn().mockResolvedValue(respond(201, { name: input.alias }));
    vi.stubGlobal('fetch', fallback);
    const unbind = bindBrowserTransport({ fetch: hostFetch, active: () => true }, host);
    try {
      await expect(createProfile(input, host)).resolves.toEqual({ name: input.alias });
      expect(hostFetch).toHaveBeenCalledExactlyOnceWith(
        '/api/plugins/profile/profiles',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(input),
        }),
      );
    } finally {
      unbind();
    }
    await expect(createProfile(input, host)).resolves.toHaveProperty('error');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('keeps a conflict explicit and rejects malformed success without replaying the write', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(409, { error: 'Profile ID is taken.' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(createProfile(input)).resolves.toEqual({ error: 'Profile ID is taken.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const body of [null, {}, { name: '' }, { name: 'another-profile' }]) {
      fetchMock.mockResolvedValueOnce(respond(201, body));
      await expect(createProfile(input)).resolves.toHaveProperty('error');
    }
    fetchMock.mockRejectedValueOnce(new Error('Offline'));
    await expect(createProfile(input)).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

describe('home coordinator', () => {
  it('posts the persona and reads the ensured session', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { sessionId: 'home', created: true }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(ensureHomeCoordinator({ profile: 'ada', name: 'ada', model: 'openai/gpt-5' })).resolves.toEqual({
      sessionId: 'home',
      created: true,
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/coordinators/home', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"profile":"ada","name":"ada","model":"openai/gpt-5"}',
    });
  });

  it('starts a regular hosted session with the chosen profile if the coordinator route is absent', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(404, { error: 'not found' }))
      .mockResolvedValueOnce(respond(201, { sessionId: 'first-po' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(ensureHomeCoordinator({ profile: 'po', name: 'Po' })).resolves.toEqual({
      sessionId: 'first-po',
      created: true,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"Po","selection":{"profile":"po"}}',
    });
  });
  it('relays the host error and rejects a malformed answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(respond(501, { error: 'Coordinators are unavailable on this host.' })),
    );
    await expect(ensureHomeCoordinator({ profile: 'ada', name: 'ada' })).resolves.toEqual({
      error: 'Coordinators are unavailable on this host.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { sessionId: 'home' })));
    await expect(ensureHomeCoordinator({ profile: 'ada', name: 'ada' })).resolves.toEqual({
      error: 'The hub answered 200.',
    });
  });
});

describe('general sessions', () => {
  it('posts no cwd and returns backing membership with the created summary', async () => {
    const workspace = { id: 'internal', root: '/server/general', kind: 'session' };
    const session = { id: 'fresh', workspaceId: 'internal', cwd: '/server/general/fresh' };
    const fetchMock = vi.fn().mockResolvedValue(respond(201, { sessionId: 'fresh', workspace, session }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(createGeneralSessionRequest({ name: 'Everyday' })).resolves.toEqual({
      sessionId: 'fresh',
      workspace,
      session,
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"Everyday"}',
    });
  });

  it('uses explicit host transport and never falls back to the default host', async () => {
    const hostId = '11111111-1111-1111-1111-111111111111';
    const fallback = vi.fn();
    const hostFetch = vi.fn().mockResolvedValue(respond(201, { sessionId: 'fresh' }));
    vi.stubGlobal('fetch', fallback);
    const unbind = bindBrowserTransport({ fetch: hostFetch, active: () => true }, hostId);
    try {
      await expect(createGeneralSessionRequest({}, hostId)).resolves.toEqual({ sessionId: 'fresh' });
      expect(hostFetch).toHaveBeenCalledWith('/api/sessions', expect.objectContaining({ body: '{}' }));
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
    await expect(createGeneralSessionRequest({}, hostId)).resolves.toHaveProperty('error');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('relays unsupported-host errors and rejects malformed success responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(respond(501, { error: 'This host cannot create a general session.' }))
        .mockResolvedValueOnce(respond(201, { sessionId: '' })),
    );
    await expect(createGeneralSessionRequest()).resolves.toEqual({
      error: 'This host cannot create a general session.',
    });
    await expect(createGeneralSessionRequest()).resolves.toHaveProperty('error');
  });
});

describe('workspace sessions', () => {
  it('lists and admits durable workspaces without creating a session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { workspaces: [{ id: 'one', root: '/one', available: true }] }))
      .mockResolvedValueOnce(respond(201, { workspace: { id: 'two', root: '/two', available: true } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listWorkspaces()).resolves.toEqual({
      workspaces: [{ id: 'one', root: '/one', available: true }],
    });
    await expect(admitWorkspace({ root: '/two' })).resolves.toEqual({
      workspace: { id: 'two', root: '/two', available: true },
    });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: '/two' }),
    });
  });

  it('admits a workspace by name alone and keeps the returned name', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respond(201, { workspace: { id: 'new', root: '/home/.po/workspace/Notes', name: 'Notes' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(admitWorkspace({ name: 'Notes' })).resolves.toEqual({
      workspace: { id: 'new', root: '/home/.po/workspace/Notes', name: 'Notes' },
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/workspaces',
      expect.objectContaining({ body: '{"name":"Notes"}' }),
    );
  });

  it('explicitly requests removal of a workspace and its sessions', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(removeWorkspace('one/two')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/one%2Ftwo?removeSessions=true', { method: 'DELETE' });
  });

  it('relays workspace removal errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(409, { error: 'Workspace still has sessions.' })));

    await expect(removeWorkspace('one')).resolves.toEqual({ error: 'Workspace still has sessions.' });
  });

  it('accepts only an inline summary in the expected workspace', async () => {
    const session = { id: 's', workspaceId: 'w' };
    const send = vi.fn().mockResolvedValueOnce(respond(201, { sessionId: 's', session }));
    vi.stubGlobal('fetch', send);
    expect(await createWorkspaceSession('w')).toEqual({ sessionId: 's', session });
    expect(send).toHaveBeenCalledTimes(1);
    send
      .mockResolvedValueOnce(respond(201, { sessionId: 's', session: { ...session, workspaceId: 'other' } }))
      .mockResolvedValueOnce(respond(200, { ...session, id: 'other' }));
    expect(await createWorkspaceSession('w')).toEqual({ sessionId: 's' });
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('creates directly in an admitted workspace', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(201, { sessionId: 'fresh' }))
      .mockResolvedValueOnce(respond(200, { id: 'fresh', workspaceId: 'one/two' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createWorkspaceSession('one/two', { name: 'work' })).resolves.toEqual({
      sessionId: 'fresh',
      session: { id: 'fresh', workspaceId: 'one/two' },
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/one%2Ftwo/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'work' }),
    });
  });

  it('requests a bounded page and carries the next cursor across search results', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(respond(200, { sessions: [], nextCursor: '123:abc' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(listWorkspaceHistory('one/two', { query: 'A & B', cursor: '456:id' })).resolves.toEqual({
      sessions: [],
      nextCursor: '123:abc',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/one%2Ftwo/history?limit=25&cursor=456%3Aid&q=A+%26+B',
      undefined,
    );
  });

  it('lists and resumes workspace history without a live replacement session', async () => {
    const thread = {
      id: 'saved',
      firstMessage: 'continue',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { sessions: [thread] }))
      .mockResolvedValueOnce(respond(200, { sessionId: 'saved' }))
      .mockResolvedValueOnce(respond(200, { id: 'saved' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listWorkspaceHistory('one/two')).resolves.toEqual({ sessions: [thread] });
    await expect(resumeWorkspaceSession('one/two', 'saved')).resolves.toEqual({
      sessionId: 'saved',
      session: { id: 'saved' },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/one%2Ftwo/history', undefined);
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/workspaces/one%2Ftwo/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId: 'saved' }),
    });
  });

  it('lists removed sessions and drops rows without their removal dates', async () => {
    const removed = {
      id: 'gone',
      firstMessage: 'hello',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
      removedAt: '2026-01-03T00:00:00.000Z',
      purgeAt: '2026-01-10T00:00:00.000Z',
    };
    const { removedAt: _removedAt, ...undated } = removed;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { sessions: [removed, { ...undated, id: 'undated' }] }))
      .mockResolvedValueOnce(respond(404, { error: 'Workspace not found.' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listRemovedSessions('one/two')).resolves.toEqual({ sessions: [removed] });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/one%2Ftwo/removed', undefined);
    await expect(listRemovedSessions('gone')).resolves.toEqual({ error: 'Workspace not found.' });
  });

  it('restores a removed session and relays a restore conflict', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { ok: true }))
      .mockResolvedValueOnce(respond(409, { error: 'This session is being deleted or is already gone.' }))
      .mockRejectedValueOnce(new Error('connection refused'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(restoreRemovedSession('one/two', 'gone')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/one%2Ftwo/removed/gone/restore', { method: 'POST' });
    await expect(restoreRemovedSession('one', 'gone')).resolves.toEqual({
      error: 'This session is being deleted or is already gone.',
    });
    await expect(restoreRemovedSession('one', 'gone')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('createSession', () => {
  it('posts the request and returns the new session id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(201, { workspace: { id: 'test-workspace', root: '/workspace/x' } }))
      .mockResolvedValueOnce(respond(201, { sessionId: 'fresh' }))
      .mockResolvedValueOnce(respond(200, { id: 'fresh', workspaceId: 'test-workspace' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createSession({ cwd: '/workspace/x', name: 'x' })).resolves.toEqual({
      sessionId: 'fresh',
      session: { id: 'fresh', workspaceId: 'test-workspace' },
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/fresh', undefined);
  });

  it('relays the hub error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(400, { error: 'A cwd string is required.' })));
    await expect(createSession({ cwd: '' })).resolves.toEqual({ error: 'A cwd string is required.' });
  });

  it('falls back to the status code when the body is not helpful', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 502 })));
    await expect(createSession({ cwd: '/x' })).resolves.toEqual({ error: 'The hub answered 502.' });
  });

  it('reports an unreachable hub instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(createSession({ cwd: '/x' })).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('restartSession', () => {
  it('posts to the session’s restart route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(202, { sessionId: 'live' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(restartSession('live')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/live/restart', { method: 'POST' });
  });

  it('escapes an id that would otherwise change the path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(202, {}));
    vi.stubGlobal('fetch', fetchMock);

    await restartSession('a/../b');
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/a%2F..%2Fb/restart', {
      method: 'POST',
    });
  });

  it('relays the hub error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(502, { error: 'The session did not stop in time.' })));
    await expect(restartSession('live')).resolves.toEqual({ error: 'The session did not stop in time.' });
  });

  it('reports an unreachable hub instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(restartSession('live')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('submitSavedPrompt', () => {
  const prompt = {
    message: 'hello',
    clientRequestId: 'request',
    images: [{ type: 'image' as const, data: 'AQ==', mimeType: 'image/png' }],
  };
  it('checks the encoded receipt without waking or reposting', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { ok: true, receiptId: 'r' }))
      .mockResolvedValueOnce(respond(404, {}))
      .mockResolvedValueOnce(respond(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(lookupSavedPrompt('dormant', 'client:abc')).resolves.toEqual({ receiptId: 'r' });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/workspaces/test-workspace/sessions/dormant/receipts/client%3Aabc',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    );
    await expect(lookupSavedPrompt('dormant', 'other')).resolves.toBeNull();
    await expect(lookupSavedPrompt('dormant', 'invalid')).rejects.toThrow('uncertain');
  });
  it('signs the same prompt and request ID after step-up', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, { action: 'session.create' }))
      .mockResolvedValueOnce(respond(200, { ok: true, receiptId: 'r' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(submitSavedPrompt('dormant', prompt, () => true)).resolves.toEqual({ receiptId: 'r' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces/test-workspace/sessions/dormant/submit', {
      signal: expect.any(AbortSignal),
      method: 'POST',
      headers: expect.objectContaining({ [STEP_UP_HEADER]: 'an-assertion' }),
      body: JSON.stringify(prompt),
    });
  });
  it('fences a changed draft or owner before step-up resubmission', async () => {
    let current = true;
    const fetchMock = vi.fn().mockImplementation(async () => {
      current = false;
      return respond(401, { action: 'session.create' });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(submitSavedPrompt('dormant', prompt, () => current)).rejects.toThrow('uncertain');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not replay a missing acknowledgement', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, {}));
    vi.stubGlobal('fetch', fetchMock);
    await expect(submitSavedPrompt('dormant', prompt, () => true)).rejects.toThrow('uncertain');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('reviveSession', () => {
  it('posts to the session’s revive route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(202, { sessionId: 'dormant' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(reviveSession('dormant')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/dormant/revive', {
      method: 'POST',
    });
  });

  it('silently wakes without a step-up retry', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(202, { sessionId: 'dormant' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(reviveSession('dormant', { silent: true })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/workspaces/test-workspace/sessions/dormant/revive', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ automatic: true }),
      method: 'POST',
    });
  });

  it('defers a silent wake when confirmation is required without signing or retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(401, { action: 'session.create', error: 'Confirm first.' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(reviveSession('dormant', { silent: true })).resolves.toEqual({ deferred: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still signs and retries a manual wake when confirmation is required', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, { action: 'session.create' }))
      .mockResolvedValueOnce(respond(202, { sessionId: 'dormant' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(reviveSession('dormant')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces/test-workspace/sessions/dormant/revive', {
      method: 'POST',
      headers: { [STEP_UP_HEADER]: 'an-assertion' },
    });
  });

  it('does not hide ordinary unauthorized refusals during silent wake', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(401, { error: 'Access denied.' })));
    await expect(reviveSession('dormant', { silent: true })).resolves.toEqual({ error: 'Access denied.', status: 401 });
  });

  it('relays the hub error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(409, { error: 'That session is already open.' })));
    await expect(reviveSession('dormant')).resolves.toEqual({ error: 'That session is already open.', status: 409 });
  });

  it('falls back to the status code when the body is not helpful', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    await expect(reviveSession('dormant')).resolves.toEqual({ error: 'The hub answered 500.', status: 500 });
  });

  it('reports an unreachable hub instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(reviveSession('dormant')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('session recovery hubApi', () => {
  it('checks missing dependencies on the dedicated /recovery route without step-up', async () => {
    const blockers = [{ kind: 'model' as const, missing: 'old/model', choices: ['new/model'], allowNone: false }];
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { blockers }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(checkSessionRecovery('dormant')).resolves.toEqual({ blockers });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/workspaces/test-workspace/sessions/dormant/recovery', {
      method: 'GET',
    });
  });

  it('returns an error when check returns a non-blocker payload or fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { ok: true })));
    await expect(checkSessionRecovery('dormant')).resolves.toEqual({
      error: 'The hub returned an invalid recovery check response.',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(404, { error: 'Not found.' })));
    await expect(checkSessionRecovery('dormant')).resolves.toEqual({ error: 'Not found.' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(checkSessionRecovery('dormant')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });

  it('applies validated recovery changes on /recovery with step-up and rejects invalid input locally', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, { action: 'session.create' }))
      .mockResolvedValueOnce(respond(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const changes = [{ kind: 'domain' as const, missing: 'old-domain', replacement: null }];
    await expect(applySessionRecovery('dormant', changes)).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces/test-workspace/sessions/dormant/recovery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [STEP_UP_HEADER]: 'an-assertion' },
      body: JSON.stringify({ action: 'apply', changes }),
    });

    const badFetch = vi.fn();
    vi.stubGlobal('fetch', badFetch);
    await expect(
      applySessionRecovery('dormant', [{ kind: 'model', missing: '   ', replacement: null }]),
    ).resolves.toEqual({ error: 'Invalid recovery changes.' });
    expect(badFetch).not.toHaveBeenCalled();
  });
});

describe('readDormantTranscriptPage', () => {
  it('requests a scoped read-only page with paging and cancellation', async () => {
    const page = {
      entries: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation: 0,
      revision: 0,
      context: [],
    };
    const fetchMock = vi.fn().mockResolvedValue(respond(200, page));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    await expect(
      readDormantTranscriptPage('dormant', { cursor: 'older', direction: 'older', limit: 10 }, signal),
    ).resolves.toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/dormant/transcript?cursor=older&direction=older&limit=10',
      { signal },
    );
  });
});
describe('readDormantActivityRun', () => {
  it('reads a saved run middle by its gap cursor and keeps unsupported for hubs without the route', async () => {
    const page = { records: [], calls: [], olderCursor: null, newerCursor: null };
    const fetchMock = vi.fn().mockResolvedValue(respond(200, page));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    await expect(readDormantActivityRun('dormant', { groupCursor: 'gap', limit: 3 }, signal)).resolves.toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/dormant/transcript?format=activity-run-v1&cursor=gap&limit=3',
      { signal },
    );
    fetchMock.mockResolvedValueOnce(respond(404, { error: 'Not found.' }));
    await expect(readDormantActivityRun('dormant', { groupCursor: 'gap' })).rejects.toMatchObject({
      code: 'unsupported',
    });
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'Invalid transcript format' }));
    await expect(readDormantActivityRun('dormant', { groupCursor: 'gap' })).rejects.toMatchObject({
      code: 'unsupported',
    });
    fetchMock.mockResolvedValueOnce(respond(409, { error: 'STALE_TRANSCRIPT_CURSOR' }));
    await expect(readDormantActivityRun('dormant', { groupCursor: 'gap' })).rejects.toThrow('STALE_TRANSCRIPT_CURSOR');
  });
});
describe('Pi session history', () => {
  it('lists valid history rows for the selected live session', async () => {
    const thread = {
      id: 'history-id',
      name: 'Earlier work',
      firstMessage: 'Fix the gate',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const unnamed = { ...thread, id: 'unnamed', name: undefined };
    const fetchMock = vi.fn().mockResolvedValue(
      respond(200, {
        sessions: [
          thread,
          unnamed,
          { ...thread, id: 7 },
          { ...thread, name: 7 },
          { ...thread, firstMessage: 7 },
          { ...thread, createdAt: 7 },
          { ...thread, updatedAt: 7 },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(listSessionHistory('live')).resolves.toEqual({ sessions: [thread, unnamed] });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/live/history', undefined);
  });

  it('reports history errors and an unreachable hub', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(500, { error: 'History is unavailable.' })));
    await expect(listSessionHistory('live')).resolves.toEqual({ error: 'History is unavailable.' });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(502, {})));
    await expect(listSessionHistory('live')).resolves.toEqual({ error: 'The hub answered 502.' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(listSessionHistory('live')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
  it('posts the selected thread when resuming', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(202, { sessionId: 'history-id' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(resumeSession('live', 'history-id')).resolves.toEqual({ sessionId: 'history-id' });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/live/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId: 'history-id' }),
    });
  });

  it('reports resume errors and an unreachable hub', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(409, { error: 'That Pi thread is already running.' })));
    await expect(resumeSession('live', 'busy')).resolves.toEqual({ error: 'That Pi thread is already running.' });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(502, {})));
    await expect(resumeSession('live', 'history-id')).resolves.toEqual({ error: 'The hub answered 502.' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(resumeSession('live', 'history-id')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});
describe('searchDirectories', () => {
  it('asks the hub for the typed path and keeps only string entries', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { directories: ['/work/app', 7, '/work/lib'] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(searchDirectories('/work/^')).resolves.toEqual(['/work/app', '/work/lib']);
    expect(fetchMock).toHaveBeenCalledWith('/api/directories?q=%2Fwork%2F%5E', undefined);
  });

  it('shows nothing when the hub declines or is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    await expect(searchDirectories('/x')).resolves.toEqual([]);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(searchDirectories('/x')).resolves.toEqual([]);
  });
});
describe('listDirectory', () => {
  it('lists home when no folder is given and a named folder otherwise', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { path: '/home/me', parent: '/home', directories: ['/home/me/code', 3] }))
      .mockResolvedValueOnce(respond(200, { path: '/', directories: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listDirectory()).resolves.toEqual({
      path: '/home/me',
      parent: '/home',
      directories: ['/home/me/code'],
    });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/directories/children', undefined);
    await expect(listDirectory('/')).resolves.toEqual({ path: '/', directories: [] });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/directories/children?path=%2F', undefined);
  });

  it('relays an unreadable folder and an unreachable hub as errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(404, { error: 'That folder cannot be read.' })));
    await expect(listDirectory('/nope')).resolves.toEqual({ error: 'That folder cannot be read.' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(listDirectory('/nope')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('workspace container fields', () => {
  it('reads the container fields strictly', () => {
    expect(
      asWorkspace({
        id: 'one',
        root: '/one',
        available: true,
        sandbox: 'container',
        sandboxState: 'running',
        sandboxReason: 'Started.',
      }),
    ).toEqual({
      id: 'one',
      root: '/one',
      available: true,
      sandbox: 'container',
      sandboxState: 'running',
      sandboxReason: 'Started.',
    });
    for (const sandboxState of ['starting', 'running', 'stopping', 'unavailable', 'failed'])
      expect(asWorkspace({ id: 'one', root: '/one', sandboxState })?.sandboxState).toBe(sandboxState);
    expect(
      asWorkspace({
        id: 'one',
        root: '/one',
        available: 'yes',
        sandbox: '',
        sandboxState: 'Running',
        sandboxReason: '',
      }),
    ).toEqual({ id: 'one', root: '/one' });
    expect(asWorkspace({ id: 'one', root: '/one', sandbox: 7, sandboxState: 3, sandboxReason: {} })).toEqual({
      id: 'one',
      root: '/one',
    });
    expect(asWorkspace({ id: 'one' })).toBeUndefined();
    expect(asWorkspace(null)).toBeUndefined();
  });

  it('patches the sandbox behind step-up and returns the parsed workspace', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, { action: 'settings.write' }))
      .mockResolvedValueOnce(
        respond(200, { workspace: { id: 'one', root: '/one', sandbox: 'container', sandboxState: 'starting' } }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(setWorkspaceSandbox('one', 'container')).resolves.toEqual({
      workspace: { id: 'one', root: '/one', sandbox: 'container', sandboxState: 'starting' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/workspaces/one');
    expect(init.method).toBe('PATCH');
    expect(init.body).toBe(JSON.stringify({ sandbox: 'container' }));
    expect((init.headers as Record<string, string>)[STEP_UP_HEADER]).toBe('an-assertion');
  });

  it('sends null to switch off and surfaces refusals and transport failures', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(409, { error: 'Docker is not running.' }))
      .mockResolvedValueOnce(respond(404, {}))
      .mockResolvedValueOnce(respond(200, { workspace: { id: 'one' } }))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(setWorkspaceSandbox('one', null)).resolves.toEqual({ error: 'Docker is not running.' });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ sandbox: null }) });
    await expect(setWorkspaceSandbox('one', null)).resolves.toEqual({ error: 'The hub answered 404.' });
    await expect(setWorkspaceSandbox('one', null)).resolves.toEqual({ error: 'The hub answered 200.' });
    await expect(setWorkspaceSandbox('one', null)).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

describe('workspace declaration discovery and HTTP metadata', () => {
  it('discovers declarations, treating only 404 as unsupported', async () => {
    const result = {
      root: '/root',
      declarations: [{ name: 'Build', instructions: 'Small changes', workspaceId: 'one' }],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, result))
      .mockResolvedValueOnce(respond(404, {}))
      .mockResolvedValueOnce(respond(400, { error: 'bad config' }))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(discoverWorkspaces('/a b')).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith('/api/directories/workspaces?path=%2Fa%20b', undefined);
    await expect(discoverWorkspaces('/root')).resolves.toEqual({ unsupported: true });
    await expect(discoverWorkspaces('/root')).resolves.toEqual({ error: 'bad config' });
    await expect(discoverWorkspaces('/root')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });

  it('reads HTTP instructions and clears them with exactly the instructions PATCH body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { workspace: { id: 'one', root: '/root', instructions: 'Draft' } }))
      .mockResolvedValueOnce(respond(200, { workspace: { id: 'one', root: '/root', instructions: '' } }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await expect(getWorkspace('a/b', signal)).resolves.toEqual({
      workspace: { id: 'one', root: '/root', instructions: 'Draft' },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/a%2Fb', { signal });
    await expect(setWorkspaceInstructions('a/b', '')).resolves.toEqual({
      workspace: { id: 'one', root: '/root', instructions: '' },
    });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces/a%2Fb', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"instructions":""}',
    });
  });

  it('returns metadata errors and sends declaration without manual instructions', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(400, { error: 'bad declaration' }))
      .mockResolvedValueOnce(respond(500, {}))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(admitWorkspace({ root: '/root', declaration: 'Build' })).resolves.toEqual({
      error: 'bad declaration',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces',
      expect.objectContaining({ body: '{"root":"/root","declaration":"Build"}' }),
    );
    await expect(getWorkspace('one')).resolves.toEqual({ error: 'The hub answered 500.' });
    await expect(setWorkspaceInstructions('one', 'draft')).resolves.toEqual({
      error: 'The cockpit hub is unreachable.',
    });
  });
});

it('replays the exact instructions PATCH after settings step-up', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(respond(401, { action: 'settings.write' }))
    .mockResolvedValueOnce(respond(200, { workspace: { id: 'one', root: '/root', instructions: 'Updated' } }));
  vi.stubGlobal('fetch', fetchMock);
  await expect(setWorkspaceInstructions('one', 'Updated')).resolves.toEqual({
    workspace: { id: 'one', root: '/root', instructions: 'Updated' },
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1]).toEqual([
    '/api/workspaces/one',
    {
      method: 'PATCH',
      body: '{"instructions":"Updated"}',
      headers: { 'Content-Type': 'application/json', [STEP_UP_HEADER]: 'an-assertion' },
    },
  ]);
});

it('treats omitted HTTP instructions as cleared without allowing hub frames to erase fetched metadata', async () => {
  const fetchMock = vi.fn().mockImplementation(async () => respond(200, { workspace: { id: 'one', root: '/root' } }));
  vi.stubGlobal('fetch', fetchMock);
  await expect(getWorkspace('one')).resolves.toEqual({ workspace: { id: 'one', root: '/root', instructions: '' } });
  await expect(setWorkspaceInstructions('one', '')).resolves.toEqual({
    workspace: { id: 'one', root: '/root', instructions: '' },
  });
  expect(asWorkspace({ id: 'one', root: '/root' })).toEqual({ id: 'one', root: '/root' });
});

describe('launch profile selection on creation', () => {
  it('sends a named profile, an explicit none, and nothing at all, as three different requests', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => respond(201, { sessionId: 'fresh' }));
    vi.stubGlobal('fetch', fetchMock);
    const bodies = () =>
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => init.body);

    await createWorkspaceSession('one', { name: 'n', selection: { profile: 'work' } });
    await createWorkspaceSession('one', { name: 'n', selection: { profile: null } });
    await createWorkspaceSession('one', { name: 'n' });
    expect(bodies()).toEqual([
      '{"name":"n","selection":{"profile":"work"}}',
      '{"name":"n","selection":{"profile":null}}',
      '{"name":"n"}',
    ]);
  });

  it('sends the same choice on the workspace-free route', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => respond(201, { sessionId: 'fresh' }));
    vi.stubGlobal('fetch', fetchMock);
    await createGeneralSessionRequest({ name: 'n', selection: { profile: null } });
    await createGeneralSessionRequest({ selection: { profile: 'work' } });
    await createGeneralSessionRequest({ name: 'n' });
    expect(fetchMock.mock.calls.map(([, init]) => init.body)).toEqual([
      '{"name":"n","selection":{"profile":null}}',
      '{"selection":{"profile":"work"}}',
      '{"name":"n"}',
    ]);
  });
});

describe('listing launch profiles', () => {
  it('reads the workspace profile API and keeps only the fields the picker may show', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      respond(200, {
        readiness: 'ready',
        profiles: [
          {
            name: 'work',
            sourceId: 'files',
            env: { TOKEN: 'secret' },
            personaPrompt: 'persona',
            integration: { credentialRef: 'ref' },
            identity: { name: 'Work', icon: 'data:image/png;base64,AA==', voice: 'x' },
          },
          { name: 'remote', sourceId: 'files', identity: { name: 'Remote', icon: 'https://cdn.example.test/r.png' } },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const catalog = await listLaunchProfiles('one/two');
    expect(catalog).toEqual({
      readiness: 'ready',
      profiles: [
        { name: 'work', sourceId: 'files', identity: { name: 'Work', icon: 'data:image/png;base64,AA==' } },
        { name: 'remote', sourceId: 'files', identity: { name: 'Remote' } },
      ],
    });
    expect(JSON.stringify(catalog)).not.toMatch(/secret|persona|credentialRef/);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/one%2Ftwo/plugins/profile/launch-profiles',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('lists what is available when a source did not become ready', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(respond(200, { readiness: 'unavailable', profiles: [{ name: 'work', sourceId: 'files' }] })),
    );
    await expect(listLaunchProfiles('one')).resolves.toEqual({
      readiness: 'unavailable',
      profiles: [{ name: 'work', sourceId: 'files' }],
    });
  });

  it.each([
    ['an error status', () => respond(500, { error: 'boom' })],
    ['a missing route', () => respond(404, { error: 'nope' })],
    ['a malformed body', () => respond(200, { profiles: 'x' })],
    ['an unreadable body', () => new Response('not json', { status: 200 })],
  ])('treats %s as unavailable so a session can still start without a profile', async (_label, answer) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer()));
    await expect(listLaunchProfiles('one')).resolves.toEqual({ readiness: 'unavailable', profiles: [] });
  });

  it('treats an unreachable hub as unavailable and passes the abort signal on', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await expect(listLaunchProfiles('one', controller.signal)).resolves.toEqual({
      readiness: 'unavailable',
      profiles: [],
    });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: controller.signal });
  });
});

describe('explicit coordinator routing', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  it('adds locally with either home or workspace scope', async () => {
    const send = vi.fn().mockImplementation(async () => respond(200, { sessionId: 'c', created: true }));
    vi.stubGlobal('fetch', send);
    await expect(addCoordinator()).resolves.toEqual({ sessionId: 'c', created: true });
    await addCoordinator('w/1');
    expect(send.mock.calls.map(([url, init]) => [url, init.body])).toEqual([
      ['/api/coordinators', '{}'],
      ['/api/coordinators', '{"workspaceId":"w/1"}'],
    ]);
  });
  it('uses the chosen home host and strips qualified workspace ownership without fallback', async () => {
    const fallback = vi.fn();
    const send = vi.fn().mockImplementation(async () => respond(200, { sessionId: 'c', created: false }));
    vi.stubGlobal('fetch', fallback);
    const unbind = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
    try {
      await expect(addCoordinator(undefined, hostId)).resolves.toEqual({ sessionId: 'c', created: false });
      await addCoordinator(`${hostId}/w/1`);
      expect(send.mock.calls.map(([url, init]) => [url, init.body])).toEqual([
        ['/api/coordinators', '{}'],
        ['/api/coordinators', '{"workspaceId":"w/1"}'],
      ]);
      await expect(addCoordinator(`${hostId}/w`, '22222222-2222-4222-8222-222222222222')).resolves.toEqual({
        error: 'The workspace belongs to another computer.',
      });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      unbind();
    }
    await expect(addCoordinator(undefined, hostId)).resolves.toHaveProperty('error');
    const disconnect = bindBrowserTransport({ fetch: send, active: () => false }, hostId);
    try {
      // active() describes encryption readiness, not whether a bound HTTP host is reachable.
      await expect(addCoordinator(`${hostId}/w`)).resolves.toEqual({ sessionId: 'c', created: false });
    } finally {
      disconnect();
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect(fallback).not.toHaveBeenCalled();
  });
  it('preserves typed setup recovery and posts the chosen profile without changing defaults', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(respond(422, { profileRequired: true, error: 'Choose a profile.' }))
      .mockResolvedValueOnce(respond(200, { sessionId: 'c', created: true }));
    vi.stubGlobal('fetch', send);
    await expect(addCoordinator('workspace')).resolves.toEqual({ profileRequired: true, error: 'Choose a profile.' });
    await expect(addCoordinator('workspace', undefined, 'work')).resolves.toEqual({ sessionId: 'c', created: true });
    expect(send.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      ['/api/coordinators', 'POST', { workspaceId: 'workspace' }],
      ['/api/coordinators', 'POST', { workspaceId: 'workspace', profile: 'work' }],
    ]);
  });
  it('loads Home and workspace catalogs from the captured host without fallback', async () => {
    const fallback = vi.fn();
    const send = vi.fn().mockImplementation(async () => respond(200, { readiness: 'ready', profiles: [] }));
    vi.stubGlobal('fetch', fallback);
    const unbind = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
    const controller = new AbortController();
    try {
      await listLaunchProfiles(undefined, controller.signal, hostId);
      await listLaunchProfiles(`${hostId}/w/1`, controller.signal, hostId);
      await expect(
        listLaunchProfiles(`${hostId}/workspace`, undefined, '22222222-2222-4222-8222-222222222222'),
      ).resolves.toEqual({ profiles: [], readiness: 'unavailable' });
      expect(send.mock.calls.map(([path, init]) => [path, init.cache, init.signal])).toEqual([
        ['/api/plugins/profile/launch-profiles', 'no-store', controller.signal],
        ['/api/workspaces/w%2F1/plugins/profile/launch-profiles', 'no-store', controller.signal],
      ]);
    } finally {
      unbind();
    }
    await expect(listLaunchProfiles(undefined, undefined, hostId)).resolves.toEqual({
      profiles: [],
      readiness: 'unavailable',
    });
    expect(fallback).not.toHaveBeenCalled();
  });
  it('preserves refusals and rejects malformed answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(respond(409, { error: 'Busy.' }))
        .mockResolvedValueOnce(new Response('bad', { status: 502 }))
        .mockResolvedValueOnce(respond(200, { sessionId: 'c' })),
    );
    await expect(addCoordinator()).resolves.toEqual({ error: 'Busy.' });
    await expect(addCoordinator()).resolves.toEqual({ error: 'The hub answered 502.' });
    await expect(addCoordinator()).resolves.toEqual({ error: 'The hub answered 200.' });
  });
  it.each([
    { target: 'Coordinator', coordinator: true, assistant: true },
    { target: 'Assistant', coordinator: false, assistant: true },
    { target: 'Session', coordinator: false, assistant: false },
  ])('posts one reviewed role change to $target', async ({ coordinator, assistant }) => {
    const send = vi.fn().mockResolvedValue(respond(200, { ok: true }));
    vi.stubGlobal('fetch', send);
    await expect(setSessionRole('s', coordinator, ['s'], assistant)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '/api/workspaces/test-workspace/sessions/s/role',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ coordinator, expectedCoordinatorSessionIds: ['s'], assistant }),
      }),
    );
  });
  it('posts a role change and preserves a 409 refusal', async () => {
    const send = vi.fn().mockResolvedValue(respond(409, { error: 'Session is busy.' }));
    vi.stubGlobal('fetch', send);
    await expect(setSessionRole('s/1', true, ['incumbent'])).resolves.toEqual({ error: 'Session is busy.' });
    expect(send).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/s%2F1/role',
      expect.objectContaining({
        method: 'POST',
        body: '{"coordinator":true,"expectedCoordinatorSessionIds":["incumbent"]}',
      }),
    );
  });
});

describe('workspace move', () => {
  it('posts the destination to the existing session scope and preserves standard errors', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { ok: true }))
      .mockResolvedValueOnce(respond(409, { error: 'Stop the run first.' }));
    vi.stubGlobal('fetch', send);
    expect(await moveSession('s 1', 'destination')).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/s%201/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"workspaceId":"destination"}',
    });
    expect(await moveSession('s 1', 'destination')).toEqual({ error: 'Stop the run first.' });
  });
  it('routes qualified source IDs to their host, sends only the local destination and refuses cross-host moves', async () => {
    const hostId = '11111111-1111-4111-8111-111111111111';
    const send = vi.fn().mockResolvedValue(respond(200, { ok: true }));
    const fallback = vi.fn();
    vi.stubGlobal('fetch', fallback);
    bindSessionApiWorkspace(() => `${hostId}/source`);
    const unbind = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
    try {
      expect(await moveSession(`${hostId}/s 1`, `${hostId}/dest/1`)).toEqual({ ok: true });
      expect(send).toHaveBeenCalledWith(
        '/api/workspaces/source/sessions/s%201/move',
        expect.objectContaining({ body: '{"workspaceId":"dest/1"}' }),
      );
      expect(await moveSession(`${hostId}/s 1`, 'local')).toHaveProperty('error');
      expect(send).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
  });
});

it('pins local and named browser writes, rejecting stale results after decoding', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const local = vi.fn(async () => new Response('local'));
  const paired = vi.fn(async () => new Response('paired'));
  const unbind = bindBrowserTransport({ active: () => false, fetch: local });
  const disconnect = bindBrowserTransport({ active: () => true, fetch: paired }, hostId);
  const apply = vi.fn();
  let epoch = 1;
  const options = { trustedEpoch: () => epoch, decode: (r: Response) => r.text(), apply };
  const path = '/api/workspaces';
  const init = { method: 'POST' };
  try {
    await runWebMutation({ scope: { kind: 'local-hub' }, hostAuthOwnerEpoch: 1 }, path, init, options);
    expect(apply).toHaveBeenCalledWith('local');
    const target = { scope: { kind: 'paired-host' as const, hostId }, hostAuthOwnerEpoch: 1 };
    await expect(
      runWebMutation(target, path, init, {
        ...options,
        decode: async (r) => {
          epoch++;
          return r.text();
        },
      }),
    ).rejects.toThrow('trusted');
    await expect(runWebMutation(target, path, init, options)).rejects.toThrow('trusted');
    expect(paired).toHaveBeenCalledTimes(1);
    expect(local).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    const cloud = vi.fn(async () => new Response('cloud'));
    await runWebMutation({ scope: { kind: 'cloud-host', hostId }, hostAuthOwnerEpoch: epoch }, path, init, {
      ...options,
      cloud,
    });
    expect(apply).toHaveBeenLastCalledWith('cloud');
  } finally {
    unbind();
    disconnect();
  }
});

it('freezes both levels of a mutation target and rejects foreign or retargeted identifiers', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const scope = { kind: 'paired-host' as const, hostId };
  const target = captureMutationTarget({ scope, hostAuthOwnerEpoch: 0, workspaceId: hostId + '/w', sessionId: 's' });
  scope.hostId = '22222222-2222-4222-8222-222222222222';
  expect(Object.isFrozen(target)).toBe(true);
  expect(Object.isFrozen(target.scope)).toBe(true);
  expect(target.scope).toEqual({ kind: 'paired-host', hostId });
  expect(() => captureMutationTarget({ ...target, scope })).toThrow('identifier');
  expect(() => captureMutationTarget({ ...target, hostAuthOwnerEpoch: -1 })).toThrow('target');
  const path = '/api/workspaces/' + encodeURIComponent(hostId + '/w') + '/sessions/';
  validateMutationPath(target, path + 's/restart');
  expect(() => validateMutationPath(target, path + 'other/restart')).toThrow('Route');
});

it('drops a late real workspace admission after the local access owner changes', async () => {
  const send = vi.fn(async () => {
    markHostAuthOwnerChanged();
    return respond(200, { workspace: { id: 'w', root: '/repo' } });
  });
  vi.stubGlobal('fetch', send);
  expect(await admitWorkspace({ root: '/repo' })).toHaveProperty('error');
  expect(send).toHaveBeenCalledOnce();
});

it('drops a stale session detail from the originally addressed paired host', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const send = vi
    .fn()
    .mockResolvedValueOnce(respond(201, { sessionId: 's' }))
    .mockImplementationOnce(async () => {
      markHostAuthOwnerChanged(id);
      return respond(200, { id: 's', workspaceId: 'w' });
    });
  const release = bindBrowserTransport({ fetch: send, active: () => true }, id);
  try {
    expect(await createWorkspaceSession(id + '/w')).toHaveProperty('error');
    expect(send.mock.calls.map(([route]) => route)).toEqual([
      '/api/workspaces/w/sessions',
      '/api/workspaces/w/sessions/s',
    ]);
  } finally {
    release();
  }
});

it('routes Cloud workspace removal only through the bound adapter and fences disposal', async () => {
  const fallback = vi.fn();
  vi.stubGlobal('fetch', fallback);
  const send = vi.fn(async () => respond(200, {}));
  const release = bindCloudMutationRequest(send);
  try {
    expect(await removeWorkspace(PO_CLOUD_HOST_ID + '/w')).toEqual({ ok: true });
    expect(send).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  expect(await removeWorkspace(PO_CLOUD_HOST_ID + '/w')).toHaveProperty('error');
  expect(fallback).not.toHaveBeenCalled();
});

it('refuses a denied session before dispatch even before its summary arrives', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  applySessionInteractions({ denied: false });
  try {
    expect(await restartSession('denied')).toHaveProperty('error');
    expect(send).not.toHaveBeenCalled();
  } finally {
    applySessionInteractions({});
  }
});

it('pins workspace admission to a named host without default fallback', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const send = vi.fn(async () => respond(201, { workspace: { id: 'w', root: '/repo' } }));
  const fallback = vi.fn();
  vi.stubGlobal('fetch', fallback);
  const release = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
  try {
    expect(await admitWorkspace({ root: '/repo' }, hostId)).toHaveProperty('workspace');
  } finally {
    release();
  }
  expect(await admitWorkspace({ root: '/repo' }, hostId)).toHaveProperty('error');
  expect(send).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
});

it.each(['admission', 'restart'])('rejects stale %s results after the adapter decodes them', async (operation) => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const response = respond(201, {});
  let decoded = false;
  vi.spyOn(response, 'json').mockImplementation(async () => {
    decoded = true;
    return { workspace: { id: 'w', root: '/repo' } };
  });
  const release = bindBrowserTransport(
    {
      fetch: async () => response,
      active: () => {
        // Invalidate just after the adapter's post-decode trust check.
        if (decoded) queueMicrotask(() => markHostAuthOwnerChanged(hostId));
        return true;
      },
    },
    hostId,
  );
  try {
    const result =
      operation === 'admission' ? await admitWorkspace({ root: '/repo' }, hostId) : await restartSession(hostId + '/s');
    expect(decoded).toBe(true);
    expect(result).toHaveProperty('error');
  } finally {
    release();
  }
});
