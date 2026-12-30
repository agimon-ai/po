import { readFileSync } from 'node:fs';

import { PROFILE_ICON_MAX_DATA_URL_LENGTH } from '@agimon-ai/po-core/profileIdentity';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { markHostAuthOwnerChanged } from '@agimon-ai/po-web-dashboard/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bindCloudApi } from '../src/services/apiTransport';
import { currentSession, fetchWithStepUp } from '../src/services/deviceTrust';
import {
  bindCoordinationReview,
  runNativeMutation,
  addCoordinator,
  coordinatorProfiles,
  createProfile,
  setSessionRole,
  createWorkspaceSession,
  createGeneralSession,
  admitWorkspace,
  admitDeclaredWorkspaces,
  discoverWorkspaces,
  listDirectory,
  searchDirectories,
  listHistory,
  loadSessionAvatar,
  openFirstSession,
  loadParticipantAvatar,
  loadSessionImage,
  deleteSessionGroup,
  refreshHostSessions,
  removeWorkspace,
  renameSessionGroup,
  requestWithStepUp,
  restartSession,
  moveSession,
  resumeThread,
  stopSession,
  uploadSessionAttachment,
} from '../src/services/hostActions';

vi.mock('../src/services/deviceTrust', () => ({ currentSession: vi.fn(), fetchWithStepUp: vi.fn() }));

const chosen = '22222222-2222-4222-8222-222222222222';
const send = vi.mocked(fetchWithStepUp);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const JSON_HEADERS = [['content-type', 'application/json']];

beforeEach(() => {
  send.mockReset();
  const paired = { hostId: '11111111-1111-4111-8111-111111111111' } as NonNullable<ReturnType<typeof currentSession>>;
  const selected = { ...paired, hostId: chosen };
  vi.mocked(currentSession).mockImplementation((id) =>
    id === paired.hostId ? paired : id === chosen || id === undefined ? selected : undefined,
  );
  bindSessionApiWorkspace((sessionId) => (sessionId === 's 1' ? 'w/1' : undefined));
});

describe('host actions through the typed host routes', () => {
  it('creates a workspace-free session on the selected host without sending a directory', async () => {
    const workspace = { id: 'internal', root: '/host/session-workspace', kind: 'session', available: true };
    const session = { id: 'new', workspaceId: workspace.id, cwd: `${workspace.root}/session-one` };
    send.mockResolvedValueOnce(json({ sessionId: 'new', workspace, session }));
    expect(await createGeneralSession(chosen, 'Weekend')).toEqual({ sessionId: 'new', workspace, session });
    expect(send).toHaveBeenCalledWith(
      { method: 'POST', target: '/api/sessions', headers: JSON_HEADERS, body: '{"name":"Weekend"}' },
      undefined,
      undefined,
      chosen,
    );
  });
  it('retains refusal and malformed-response failures without falling back to another host', async () => {
    send
      .mockResolvedValueOnce(json({ error: 'Unsupported host.' }, 501))
      .mockResolvedValueOnce(json({ sessionId: '' }));
    expect(await createGeneralSession(chosen)).toEqual({ error: 'Unsupported host.' });
    expect(await createGeneralSession(chosen)).toHaveProperty('error');
    expect(send.mock.calls).toHaveLength(2);
    expect(send.mock.calls.every((call) => call[3] === chosen)).toBe(true);
  });
  it('uses a matching inline summary and rejects mismatched identities', async () => {
    const session = { id: 's', workspaceId: 'w' };
    send.mockResolvedValueOnce(json({ sessionId: 's', session }));
    expect(await createWorkspaceSession('w')).toEqual({ sessionId: 's', session });
    expect(send).toHaveBeenCalledTimes(1);
    send
      .mockResolvedValueOnce(json({ sessionId: 's', session: { ...session, id: 'other' } }))
      .mockResolvedValueOnce(json({ ...session, workspaceId: 'other' }));
    expect(await createWorkspaceSession('w')).toEqual({ sessionId: 's' });
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('creates a session at the workspace scope, then reads its summary', async () => {
    send
      .mockResolvedValueOnce(json({ sessionId: 's 1' }))
      .mockResolvedValueOnce(json({ id: 's 1', workspaceId: 'w/1', name: 'one' }));

    expect(await createWorkspaceSession('w/1', 'one')).toEqual({
      sessionId: 's 1',
      session: { id: 's 1', workspaceId: 'w/1', name: 'one' },
    });
    expect(send.mock.calls.map(([request]) => request)).toEqual([
      { method: 'POST', target: '/api/workspaces/w%2F1/sessions', headers: JSON_HEADERS, body: '{"name":"one"}' },
      { method: 'GET', target: '/api/workspaces/w%2F1/sessions/s%201' },
    ]);
  });

  it('addresses a session through the host ownership lookup', async () => {
    send.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await stopSession('s 1')).toBeUndefined();
    expect(await restartSession('s 1')).toBeUndefined();
    expect(await removeWorkspace('w/1')).toBeUndefined();
    expect(send.mock.calls.map(([request]) => `${request.method} ${request.target}`)).toEqual([
      'DELETE /api/workspaces/w%2F1/sessions/s%201',
      'POST /api/workspaces/w%2F1/sessions/s%201/restart',
      'DELETE /api/workspaces/w%2F1?removeSessions=true',
    ]);
  });

  it('refuses a session whose workspace is unknown rather than guessing a scope', async () => {
    await expect(stopSession('elsewhere')).rejects.toThrow("Workspace is unavailable for session 'elsewhere'.");
    expect(send).not.toHaveBeenCalled();
  });

  it("reports the host's own refusal, or its status", async () => {
    send.mockResolvedValueOnce(json({ error: 'Session is busy.' }, 409)).mockResolvedValueOnce(json({}, 500));
    expect(await stopSession('s 1')).toEqual({ error: 'Session is busy.' });
    expect(await removeWorkspace('w/1')).toEqual({ error: 'Po answered 500.' });
  });

  it('reports a call the channel never carried, such as a declined Face ID', async () => {
    send.mockRejectedValueOnce(new Error('User canceled the operation.'));
    expect(await resumeThread({ workspaceId: 'w/1' }, 't1')).toEqual({
      error: 'The request did not reach Po on your computer.',
    });
  });

  it('lists only well-formed history threads', async () => {
    const thread = { id: 't1', firstMessage: 'hi', updatedAt: '2026-10-13' };
    send.mockResolvedValueOnce(json({ sessions: [thread, { id: 't2' }] }));
    expect(await listHistory({ sessionId: 's 1' })).toEqual({ sessions: [thread] });
    expect(send).toHaveBeenCalledWith({ method: 'GET', target: '/api/workspaces/w%2F1/sessions/s%201/history' });
  });

  it('resumes into the session that asked', async () => {
    send.mockResolvedValueOnce(json({ sessionId: 's 2' }));
    expect(await resumeThread({ sessionId: 's 1' }, 't1')).toEqual({ sessionId: 's 2' });
    expect(send).toHaveBeenCalledWith(
      {
        method: 'POST',
        target: '/api/workspaces/w%2F1/sessions/s%201/resume',
        headers: JSON_HEADERS,
        body: '{"targetSessionId":"t1"}',
      },
      undefined,
      undefined,
      chosen,
    );
  });
});

describe('requestWithStepUp, as a fill receives it', () => {
  it('carries headers and byte bodies instead of dropping them', async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 201 }));
    const response = await requestWithStepUp('/api/workspaces/w1/plugins/git/worktrees', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Uint8Array.of(1, 2, 3),
    });
    expect(response.status).toBe(201);
    expect(send).toHaveBeenCalledWith(
      {
        method: 'POST',
        target: '/api/workspaces/w1/plugins/git/worktrees',
        headers: [['content-type', 'application/octet-stream']],
        body: Uint8Array.of(1, 2, 3),
      },
      undefined,
      undefined,
      chosen,
    );
  });

  it('stays inside /api', async () => {
    await expect(requestWithStepUp('/api/remote/trusted-devices')).rejects.toThrow();
    await expect(requestWithStepUp('https://evil.example/api')).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});

it('encodes session image bytes without changing MIME guards or the scoped route', async () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  send.mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'image/png; charset=binary' } }));
  const image = await loadSessionImage('s 1', 'images/one.png');
  expect(image.url).toBe(`data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
  expect(image.dispose()).toBeUndefined();
  send.mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'text/plain' } }));
  await expect(loadSessionImage('s 1', 'images/one.png')).rejects.toThrow('not an image');
});

it('loads a session avatar as a data URI and refuses SVG, which React Native cannot draw', async () => {
  send.mockResolvedValueOnce(new Response(Uint8Array.of(1), { headers: { 'content-type': 'image/png' } }));
  expect(await loadSessionAvatar('s 1', 'v 1')).toBe('data:image/png;base64,AQ==');
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: expect.stringContaining('/avatar?v=v%201') }),
  );
  send.mockResolvedValueOnce(new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }));
  await expect(loadSessionAvatar('s 1', 'v 1')).rejects.toThrow('SVG');
});

it('wires a stable session-bound participant loader into the live screen', () => {
  const app = readFileSync(new URL('../src/app/routes/SessionRoute.tsx', import.meta.url), 'utf8');
  expect(app).toMatch(
    /useCallback\(\s*\(profileId: string\) => loadParticipantAvatar\(sessionId, profileId\),\s*\[sessionId\],?\s*\)/u,
  );
  expect(app).toContain('loadParticipantAvatar: participantAvatar');
});

it('loads participant avatars through the owning host with encoded session and profile paths', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  bindSessionApiWorkspace(() => `${hostId}/w/1`);
  send.mockResolvedValueOnce(new Response(Uint8Array.of(1), { headers: { 'content-type': 'image/png' } }));
  expect(await loadParticipantAvatar(`${hostId}/s 1`, 'person/a b')).toBe('data:image/png;base64,AQ==');
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { method: 'GET', target: '/api/workspaces/w%2F1/sessions/s%201/plugins/profile/person/person%2Fa%20b/avatar' },
    undefined,
    undefined,
    hostId,
  );
});

// Participant results are shared for the app's life, so each case below reads its own person.
it('keeps initials for missing participant pictures, but rejects other failures and unknown sessions', async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(loadParticipantAvatar('s 1', 'person-missing')).resolves.toBeUndefined();
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(loadParticipantAvatar('s 1', 'person-refused')).rejects.toThrow('403');
  send.mockRejectedValueOnce(new Error('Unavailable'));
  await expect(loadParticipantAvatar('s 1', 'person-down')).rejects.toThrow('Unavailable');
  send.mockClear();
  await expect(loadParticipantAvatar('unknown', 'person')).rejects.toThrow('Workspace is unavailable');
  expect(send).not.toHaveBeenCalled();
});

it('shares one participant read between rows, including a missing picture, and retries a failure', async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await Promise.all([loadParticipantAvatar('s 1', 'person-rows'), loadParticipantAvatar('s 1', 'person-rows')]);
  await loadParticipantAvatar('s 1', 'person-rows');
  expect(send).toHaveBeenCalledTimes(1);
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(loadParticipantAvatar('s 1', 'person-retry')).rejects.toThrow('503');
  send.mockResolvedValueOnce(new Response(Uint8Array.of(1), { headers: { 'content-type': 'image/png' } }));
  await expect(loadParticipantAvatar('s 1', 'person-retry')).resolves.toBe('data:image/png;base64,AQ==');
});

it.each(['image/svg+xml', 'image/avif', 'text/html'])('refuses participant avatar content of type %s', async (type) => {
  send.mockResolvedValueOnce(new Response('not raster', { headers: { 'content-type': type } }));
  await expect(loadParticipantAvatar('s 1', `person-${type}`)).rejects.toThrow();
});

it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])(
  'bounds %s participant data URIs even without a content-length header',
  async (type) => {
    const prefix = `data:${type};base64,`;
    const size = Math.floor((PROFILE_ICON_MAX_DATA_URL_LENGTH - prefix.length) / 4) * 3;
    send.mockResolvedValueOnce(new Response(new Uint8Array(size), { headers: { 'content-type': type } }));
    const uri = await loadParticipantAvatar('s 1', `fits-${type}`);
    expect(uri?.startsWith(prefix)).toBe(true);
    expect(uri!.length).toBeLessThanOrEqual(PROFILE_ICON_MAX_DATA_URL_LENGTH);
    send.mockResolvedValueOnce(new Response(new Uint8Array(size + 1), { headers: { 'content-type': type } }));
    await expect(loadParticipantAvatar('s 1', `large-${type}`)).rejects.toThrow('too large');
  },
);

it('refuses an oversized declared avatar before reading its bytes', async () => {
  const response = new Response(null, {
    headers: { 'content-type': 'image/png', 'content-length': String(PROFILE_ICON_MAX_DATA_URL_LENGTH) },
  });
  const read = vi.spyOn(response, 'arrayBuffer');
  send.mockResolvedValueOnce(response);
  await expect(loadParticipantAvatar('s 1', 'person-declared')).rejects.toThrow('too large');
  expect(read).not.toHaveBeenCalled();
});

it.each(['@artifact:generated-images/concept one.png', 'artifact:generated-images/concept one.png'])(
  'loads %s through the scoped artifact route while retaining image MIME validation',
  async (reference) => {
    send.mockResolvedValueOnce(new Response(Uint8Array.of(1), { headers: { 'content-type': 'image/png' } }));
    expect(await loadSessionImage('s 1', reference)).toMatchObject({ url: 'data:image/png;base64,AQ==' });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      method: 'GET',
      target:
        '/api/workspaces/w%2F1/sessions/s%201/plugins/artifacts/content?path=generated-images%2Fconcept%20one.png',
    });
    send.mockResolvedValueOnce(new Response('not an image', { headers: { 'content-type': 'text/plain' } }));
    await expect(loadSessionImage('s 1', reference)).rejects.toThrow('not an image');
  },
);

it('uploads a picked file as bytes to the session attachments route, as web does, and reports refusals', async () => {
  const stored = { path: '/tmp/a b.pdf', mimeType: 'application/pdf', size: 3 };
  send.mockResolvedValueOnce(json(stored, 201));
  const file = { name: 'a b.pdf', mimeType: 'application/pdf', bytes: Uint8Array.of(1, 2, 3) };
  expect(await uploadSessionAttachment('s 1', file)).toEqual(stored);
  expect(send).toHaveBeenCalledWith(
    {
      method: 'POST',
      target: '/api/workspaces/w%2F1/sessions/s%201/attachments?name=a%20b.pdf',
      headers: [['content-type', 'application/pdf']],
      body: Uint8Array.of(1, 2, 3),
    },
    undefined,
    undefined,
    chosen,
  );
  send.mockResolvedValueOnce(json({ error: 'The attachment exceeds the 8 MB upload limit.' }, 413));
  await expect(uploadSessionAttachment('s 1', file)).rejects.toThrow('8 MB');
  send.mockResolvedValueOnce(json({ path: 1 }, 201));
  await expect(uploadSessionAttachment('s 1', file)).rejects.toThrow('invalid attachment');
});

it('routes explicit root actions to their computer without changing default transport', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  send
    .mockResolvedValueOnce(json({ workspace: { id: 'w', root: '/work' } }))
    .mockResolvedValueOnce(json({ path: '/work', directories: [] }))
    .mockResolvedValueOnce(json({ directories: ['/work'] }))
    .mockResolvedValueOnce(json({ directories: ['/default'] }));
  await admitWorkspace({ name: 'Po' }, hostId);
  await listDirectory('/work', hostId);
  expect(await searchDirectories('work', hostId)).toEqual(['/work']);
  for (const call of send.mock.calls.slice(0, 3)) expect(call.slice(1)).toEqual([undefined, undefined, hostId]);
  expect(await searchDirectories('default')).toEqual(['/default']);
  expect(send.mock.calls[3]).toHaveLength(1);
});

describe('declared workspace admission', () => {
  it('discovers declarations on an explicit host, with only 404 treated as unsupported', async () => {
    const declarations = {
      root: '/repo',
      declarations: [{ name: 'Build', instructions: 'Keep small.', workspaceId: 'w1' }],
    };
    send
      .mockResolvedValueOnce(json(declarations))
      .mockResolvedValueOnce(json({}, 404))
      .mockResolvedValueOnce(json({ error: 'Invalid config.' }, 400))
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(json({ root: '/repo', declarations: [{ name: 1 }] }));
    expect(await discoverWorkspaces('/repo a', chosen)).toEqual(declarations);
    expect(send).toHaveBeenLastCalledWith(
      { method: 'GET', target: '/api/directories/workspaces?path=%2Frepo%20a' },
      undefined,
      undefined,
      chosen,
    );
    expect(await discoverWorkspaces('/repo')).toEqual({ unsupported: true });
    expect(await discoverWorkspaces('/repo')).toEqual({ error: 'Invalid config.' });
    expect(await discoverWorkspaces('/repo')).toEqual({ error: expect.stringContaining('did not reach') });
    expect(await discoverWorkspaces('/repo')).toEqual({ error: 'Po returned invalid workspace declarations.' });
  });

  it('posts selected declarations sequentially on the chosen host and retains per-name records', async () => {
    let release!: (response: Response) => void;
    send
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce(json({ error: 'Try later.' }, 409));
    const pending = admitDeclaredWorkspaces({ path: '/resolved', names: ['Build', 'Plan'] }, chosen);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(send).toHaveBeenCalledTimes(1);
    release(json({ workspace: { id: 'build', root: '/resolved', name: 'Build' } }));
    expect(await pending).toEqual({
      results: [
        { name: 'Build', workspace: { id: 'build', root: '/resolved', name: 'Build' } },
        { name: 'Plan', error: 'Try later.' },
      ],
    });
    expect(send.mock.calls.map(([request, , , hostId]) => [JSON.parse(request.body as string), hostId])).toEqual([
      [{ root: '/resolved', declaration: 'Build' }, chosen],
      [{ root: '/resolved', declaration: 'Plan' }, chosen],
    ]);
  });

  it('includes optional manual instructions without converting empty strings to omission', async () => {
    send.mockResolvedValueOnce(json({ workspace: { id: 'w', root: '/repo' } }));
    await admitWorkspace({ root: '/repo', name: 'Manual', instructions: '' }, chosen);
    expect(send.mock.calls[0]?.[0].body).toBe(JSON.stringify({ root: '/repo', name: 'Manual', instructions: '' }));
  });
});

describe('coordinator actions', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  it('routes local, chosen home and qualified workspace requests', async () => {
    send.mockImplementation(async () => json({ sessionId: 'c', created: false }));
    await expect(addCoordinator()).resolves.toEqual({ sessionId: 'c', created: false });
    await addCoordinator(undefined, hostId);
    await addCoordinator(`${hostId}/w/1`);
    expect(send.mock.calls.map(([request]) => request)).toEqual([
      { method: 'POST', target: '/api/coordinators', headers: JSON_HEADERS, body: '{}' },
      { method: 'POST', target: '/api/coordinators', headers: JSON_HEADERS, body: '{}' },
      { method: 'POST', target: '/api/coordinators', headers: JSON_HEADERS, body: '{"workspaceId":"w/1"}' },
    ]);
    expect(send.mock.calls.slice(1).map((call) => call[3])).toEqual([hostId, hostId]);
    send.mockClear();
    await expect(addCoordinator(`${hostId}/w`, 'other')).resolves.toEqual({
      error: 'The workspace belongs to another computer.',
    });
    expect(send).not.toHaveBeenCalled();
  });
  it('does not retry another host on disconnection, refusal or malformed success', async () => {
    send
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(json({ error: 'Busy.' }, 409))
      .mockResolvedValueOnce(json({ sessionId: 'c' }))
      .mockResolvedValueOnce(new Response('bad', { status: 502 }));
    for (const error of [
      'The request did not reach Po on your computer.',
      'Busy.',
      'Po answered 200.',
      'Po answered 502.',
    ])
      await expect(addCoordinator(undefined, hostId)).resolves.toEqual({ error });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.every((call) => call[3] === hostId)).toBe(true);
  });
  it('recovers only typed 422 and sends the explicit profile on the same host', async () => {
    send
      .mockResolvedValueOnce(json({ profileRequired: true, error: 'Choose.' }, 422))
      .mockResolvedValueOnce(json({ sessionId: 'c', created: true }))
      .mockResolvedValueOnce(json({ profileRequired: true, error: 'Busy.' }, 409))
      .mockResolvedValueOnce(json({ error: 'Choose a profile.' }, 422));
    expect(await addCoordinator(`${hostId}/w`, hostId)).toEqual({ profileRequired: true, error: 'Choose.' });
    expect(await addCoordinator(`${hostId}/w`, hostId, 'My profile')).toEqual({ sessionId: 'c', created: true });
    expect(JSON.parse(send.mock.calls[1][0].body as string)).toEqual({ workspaceId: 'w', profile: 'My profile' });
    expect(await addCoordinator(undefined, hostId)).toEqual({ error: 'Busy.' });
    expect(await addCoordinator(undefined, hostId)).toEqual({ error: 'Choose a profile.' });
    expect(send.mock.calls.every((call) => call[3] === hostId)).toBe(true);
  });
  it('sends the Create assistant intent only when asked', async () => {
    send.mockResolvedValue(json({ sessionId: 'c', created: true }));
    await addCoordinator(`${hostId}/w`, hostId, 'My profile', true);
    expect(JSON.parse(send.mock.calls[0][0].body as string)).toEqual({
      workspaceId: 'w',
      profile: 'My profile',
      bot: true,
    });
    await addCoordinator(`${hostId}/w`, hostId, 'My profile');
    expect(JSON.parse(send.mock.calls[1][0].body as string)).not.toHaveProperty('bot');
  });
  it('reads Home and workspace catalogs on their captured host and carries cancellation', async () => {
    const controller = new AbortController();
    const catalog = { readiness: 'ready', profiles: [{ name: 'Calm', sourceId: 'files' }] };
    send.mockImplementation(async () => json(catalog));
    expect(await coordinatorProfiles(hostId, undefined, controller.signal)).toEqual(catalog);
    expect(await coordinatorProfiles(hostId, `${hostId}/w/1`, controller.signal)).toEqual(catalog);
    expect(send.mock.calls.map((call) => call[0].target)).toEqual([
      '/api/plugins/profile/launch-profiles',
      '/api/workspaces/w%2F1/plugins/profile/launch-profiles',
    ]);
    expect(send.mock.calls.every((call) => call[2] === controller.signal && call[3] === hostId)).toBe(true);
    controller.abort();
    expect(await coordinatorProfiles(hostId, undefined, controller.signal)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('distinguishes a failed catalog read from an empty catalog and can reload the same workspace', async () => {
    const { signal } = new AbortController();
    const workspaceId = `${hostId}/w`;
    const catalog = { readiness: 'ready', profiles: [] };
    send
      .mockResolvedValueOnce(json({ error: 'Profile configuration is unavailable' }, 500))
      .mockResolvedValueOnce(json({ profiles: [] }))
      .mockResolvedValueOnce(json(catalog));
    await expect(coordinatorProfiles(hostId, workspaceId, signal)).resolves.toEqual({
      error: 'Profile configuration is unavailable',
    });
    await expect(coordinatorProfiles(hostId, workspaceId, signal)).resolves.toEqual({
      error: 'Po returned an invalid profile list.',
    });
    await expect(coordinatorProfiles(hostId, workspaceId, signal)).resolves.toEqual(catalog);
    expect(send.mock.calls.map(([request, , , host]) => [request.target, host])).toEqual(
      Array.from({ length: 3 }, () => ['/api/workspaces/w/plugins/profile/launch-profiles', hostId]),
    );
  });
  it('saves a coordinator profile on the captured host and surfaces refusals', async () => {
    const input = { alias: 'calm', displayName: 'Calm', preset: 'focused' as const };
    send
      .mockResolvedValueOnce(json({ name: 'calm' }, 201))
      .mockResolvedValueOnce(json({ error: 'Profile alias is taken' }, 409));
    expect(await createProfile(input, hostId)).toEqual({ name: 'calm' });
    expect(send.mock.calls[0][0].target).toBe('/api/plugins/profile/profiles');
    expect(JSON.parse(send.mock.calls[0][0].body as string)).toEqual(input);
    expect(await createProfile(input, hostId)).toEqual({ error: 'Profile alias is taken' });
    expect(send.mock.calls.every((call) => call[3] === hostId)).toBe(true);
  });
  it.each([
    { target: 'Coordinator', coordinator: true, assistant: true },
    { target: 'Assistant', coordinator: false, assistant: true },
    { target: 'Session', coordinator: false, assistant: false },
  ])('posts one reviewed role change to $target', async ({ coordinator, assistant }) => {
    bindSessionApiWorkspace(() => hostId + '/w');
    send.mockResolvedValueOnce(json({ ok: true }));
    await expect(setSessionRole(hostId + '/s', coordinator, ['s'], assistant)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].target).toBe('/api/workspaces/w/sessions/s/role');
    expect(JSON.parse(send.mock.calls[0][0].body as string)).toEqual({
      coordinator,
      expectedCoordinatorSessionIds: ['s'],
      assistant,
    });
  });
  it('routes owner-qualified session roles and preserves 409', async () => {
    const sessionId = `${hostId}/s 1`;
    bindSessionApiWorkspace(() => `${hostId}/w/1`);
    send.mockResolvedValueOnce(json({ error: 'Busy.' }, 409));
    await expect(setSessionRole(sessionId, true)).resolves.toEqual({ error: 'Busy.' });
    expect(send).toHaveBeenCalledWith(
      {
        method: 'POST',
        target: '/api/workspaces/w%2F1/sessions/s%201/role',
        headers: JSON_HEADERS,
        body: '{"coordinator":true}',
      },
      undefined,
      undefined,
      hostId,
    );
  });
});

it('moves through the original session scope, then refreshes from the destination', async () => {
  send.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json({ id: 's 1', workspaceId: 'dest/1' }));
  expect(await moveSession('s 1', 'dest/1')).toEqual({ session: { id: 's 1', workspaceId: 'dest/1' } });
  expect(send.mock.calls.map(([request]) => request)).toEqual([
    {
      method: 'POST',
      target: '/api/workspaces/w%2F1/sessions/s%201/move',
      headers: JSON_HEADERS,
      body: '{"workspaceId":"dest/1"}',
    },
    { method: 'GET', target: '/api/workspaces/dest%2F1/sessions/s%201' },
  ]);
});
it('keeps move refusals visible and refuses another computer before sending', async () => {
  send.mockResolvedValueOnce(json({ error: 'Session is busy.' }, 409));
  expect(await moveSession('s 1', 'dest')).toEqual({ error: 'Session is busy.' });
  expect(await moveSession('s 1', '11111111-1111-4111-8111-111111111111/dest')).toHaveProperty('error');
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps qualified move IDs on their owning host while sending a local destination', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  bindSessionApiWorkspace(() => `${hostId}/source`);
  send.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json({ id: 's 1', workspaceId: 'dest' }));
  expect(await moveSession(`${hostId}/s 1`, `${hostId}/dest`)).toEqual({ session: { id: 's 1', workspaceId: 'dest' } });
  expect(send.mock.calls.map(([request, , , owner]) => [request, owner])).toEqual([
    [
      {
        method: 'POST',
        target: '/api/workspaces/source/sessions/s%201/move',
        headers: JSON_HEADERS,
        body: '{"workspaceId":"dest"}',
      },
      hostId,
    ],
    [{ method: 'GET', target: '/api/workspaces/dest/sessions/s%201' }, hostId],
  ]);
});

describe('first session', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const po = { alias: 'dev-po', name: 'Dev Po' };

  it('opens the home coordinator as the chosen Po and answers the qualified id', async () => {
    send.mockResolvedValueOnce(json({ sessionId: 'c' }));
    await expect(openFirstSession(hostId, po)).resolves.toEqual({ sessionId: `${hostId}/c` });
    expect(send.mock.calls[0]?.[0]).toEqual({
      method: 'POST',
      target: '/api/coordinators/home',
      headers: JSON_HEADERS,
      body: '{"profile":"dev-po","name":"Dev Po"}',
    });
  });

  it('answers the error when the coordinator cannot open', async () => {
    send.mockResolvedValueOnce(json({ error: 'No model.' }, 422));
    await expect(openFirstSession(hostId, po)).resolves.toEqual({ error: 'No model.' });
  });
});

describe('session group bulk actions and strict host refresh', () => {
  const hostA = '11111111-1111-4111-8111-111111111111';

  it('classifies all 6 structured bulk outcomes accurately without inventing counts on non-JSON 500', async () => {
    send.mockResolvedValueOnce(json({ sessions: 2 }, 200));
    expect(await renameSessionGroup('review', 'qa', hostA)).toEqual({ ok: true, sessions: 2 });
    expect(send.mock.calls[0]?.[3]).toBe(hostA);

    send.mockResolvedValueOnce(json({ sessions: 0 }, 200));
    expect(await deleteSessionGroup('review', hostA)).toEqual({ ok: true, sessions: 0 });

    send.mockResolvedValueOnce(json({ error: 'Partial failure', sessions: 1, failed: ['s2'] }, 500));
    expect(await deleteSessionGroup('review', hostA)).toEqual({
      error: 'Partial failure',
      kind: 'partial',
      status: 500,
      sessions: 1,
      failed: ['s2'],
    });

    send.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain' } }));
    expect(await renameSessionGroup('review', 'qa', hostA)).toEqual({
      error: 'Po answered 502.',
      kind: 'failed',
      status: 502,
    });

    send.mockResolvedValueOnce(json({ error: 'Invalid name' }, 400));
    expect(await renameSessionGroup('review', '', hostA)).toEqual({
      error: 'Invalid name',
      kind: 'validation',
      status: 400,
    });

    send.mockResolvedValueOnce(json({ error: 'Forbidden' }, 403));
    expect(await deleteSessionGroup('review', hostA)).toEqual({
      error: 'Forbidden',
      kind: 'forbidden',
      status: 403,
    });

    send.mockRejectedValueOnce(new Error('Host offline'));
    expect(await deleteSessionGroup('review', hostA)).toEqual({
      error: 'The request did not reach Po on your computer.',
      kind: 'unreachable',
      status: 0,
    });
  });

  it('rejects malformed workspace or session records atomically during refreshHostSessions', async () => {
    send.mockResolvedValueOnce(
      json({
        workspaces: [
          { id: 'ws-1', name: 'Valid', path: '/valid' },
          { id: '', name: 'Malformed' },
        ],
      }),
    );
    const badWs = await refreshHostSessions(hostA);
    expect(badWs).toHaveProperty('error');

    send
      .mockResolvedValueOnce(json({ workspaces: [{ id: 'ws-1', name: 'Valid', path: '/valid' }] }))
      .mockResolvedValueOnce(
        json({
          sessions: [
            { id: 's1', workspaceId: 'ws-1', name: 'Good', groups: ['review'] },
            { id: 's2', name: 'Missing workspaceId' },
          ],
        }),
      );
    const badSession = await refreshHostSessions(hostA);
    expect(badSession).toHaveProperty('error');
  });
});

it('pins sealed mutations, strips ownership and never falls back after Cloud unbind', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  vi.mocked(currentSession).mockReturnValue({ hostId } as NonNullable<ReturnType<typeof currentSession>>);
  const workspaceId = hostId + '/w';
  const target = { scope: { kind: 'paired-host' as const, hostId }, workspaceId, hostAuthOwnerEpoch: 2 };
  const path = '/api/workspaces/' + encodeURIComponent(workspaceId);
  const init = { method: 'DELETE' };
  const apply = vi.fn();
  const options = { trustedEpoch: () => 2, decode: (r: Response) => r.json(), apply };
  send.mockResolvedValueOnce(json('paired'));
  await runNativeMutation(target, path, init, options);
  expect(send).toHaveBeenCalledWith({ method: 'DELETE', target: '/api/workspaces/w' }, undefined, undefined, hostId);
  const cloud = { ...target, scope: { kind: 'cloud-host' as const, hostId } };
  const unbind = bindCloudApi(hostId, async () => json('cloud'));
  try {
    await expect(runNativeMutation(target, path, init, options)).rejects.toThrow('binding');
    await runNativeMutation(cloud, path, init, options);
    expect(apply).toHaveBeenLastCalledWith('cloud');
  } finally {
    unbind();
  }
  await expect(runNativeMutation(cloud, path, init, options)).rejects.toThrow('binding');
  expect(send).toHaveBeenCalledTimes(1);
});

it('checks Cloud trust again after asynchronous body conversion', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const cloud = vi.fn(async () => json('cloud'));
  const unbind = bindCloudApi(hostId, cloud);
  let trusted = true;
  try {
    const pending = runNativeMutation(
      { scope: { kind: 'cloud-host', hostId }, hostAuthOwnerEpoch: 1 },
      '/api/workspaces',
      { method: 'POST', body: '{}' },
      { trustedEpoch: () => (trusted ? 1 : undefined), decode: (r) => r.json(), apply: vi.fn() },
    );
    trusted = false;
    await expect(pending).rejects.toThrow('trusted');
    expect(cloud).not.toHaveBeenCalled();
  } finally {
    unbind();
  }
});

it('drops a session creation after owner replacement during the detail read', async () => {
  send.mockResolvedValueOnce(json({ sessionId: 'new' })).mockImplementationOnce(async () => {
    markHostAuthOwnerChanged(chosen);
    return json({ id: 'new', workspaceId: 'w' });
  });
  expect(await createWorkspaceSession(chosen + '/w')).toHaveProperty('error');
  expect(send.mock.calls.map((call) => call[3])).toEqual([chosen, chosen]);
});

it('never continues a declaration batch on a replacement owner', async () => {
  send.mockImplementationOnce(async () => {
    markHostAuthOwnerChanged(chosen);
    return json({ workspace: { id: 'w', root: '/repo' } });
  });
  const { results } = await admitDeclaredWorkspaces({ path: '/repo', names: ['Build', 'Test'] }, chosen);
  expect(results.every((result) => result.error)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it('refuses revoked Cloud admission and a disconnected sealed session without fallback', async () => {
  const release = bindCloudApi(chosen, async () => {
    release();
    return json({ workspace: { id: 'w', root: '/repo' } });
  });
  expect(await admitWorkspace({ root: '/repo' }, chosen)).toHaveProperty('error');
  vi.mocked(currentSession).mockReturnValue(undefined);
  expect(await restartSession('s 1')).toHaveProperty('error');
  expect(send).not.toHaveBeenCalled();
});

it('refuses coordination review after owner replacement before submission or while awaiting PATCH', async () => {
  const change = { method: 'PATCH', headers: { 'if-match': '"rev"' }, body: '{"coordination":null}' };
  const stale = bindCoordinationReview(chosen, 'w')!;
  markHostAuthOwnerChanged(chosen);
  await expect(stale(change)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  const submit = bindCoordinationReview(chosen, 'w')!;
  send.mockImplementationOnce(async () => {
    markHostAuthOwnerChanged(chosen);
    return json({});
  });
  await expect(submit(change)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toMatchObject({ method: 'PATCH', target: '/api/workspaces/w', body: change.body });
});

it('keeps coordination review paired-only and preserves stale-token responses', async () => {
  const cloud = vi.fn(async () => json({}));
  const release = bindCloudApi(chosen, cloud);
  try {
    expect(bindCoordinationReview(chosen, 'w')).toBeUndefined();
    expect(cloud).not.toHaveBeenCalled();
  } finally {
    release();
  }
  send.mockResolvedValueOnce(json({}, 409));
  await expect(bindCoordinationReview(chosen, 'w')!({ method: 'PATCH' })).resolves.toMatchObject({ status: 409 });
});
