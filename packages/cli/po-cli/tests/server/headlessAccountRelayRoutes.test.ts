import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import { expect, it, vi } from 'vitest';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

const principal = {
  protocolVersion: 1,
  issuer: 'https://team.example',
  subject: 'alex',
  org: 'team',
  hostId: 'mac',
  linkBinding: 'binding',
  deviceAdmissionId: 'phone',
  enrollmentGeneration: '1',
  grantEpoch: '1',
} as const;
const headers = {
  authorization: 'Bearer secret',
  'x-po-api-caller-locality': 'remote',
  'x-po-api-caller-device-id': 'phone',
  'x-po-api-caller-step-up': 'unavailable',
  'x-po-api-caller-access': 'member',
  'x-po-api-caller-account-relay': JSON.stringify(principal),
};

it('filters account relay lists and etags before serialization and rechecks actions, admission and ACLs', async () => {
  const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
  const rows = Array.from({ length: 37 }, (_, i) => ({
    id: 's' + i,
    workspaceId: i < 8 ? 'launch' : i < 22 ? 'engineering' : i < 30 ? 'personal' : 'client',
    name: i === 7 ? 'Partner pricing' : 'session ' + i,
    createdAt: '2025-01-01',
  }));
  const workspaces = ['launch', 'engineering'].map((workspaceId) => ({
    workspaceId,
    sessionIds: rows.filter((row) => row.workspaceId === workspaceId && row.id !== 's7').map((row) => row.id),
  }));
  const grant = { view: true, send: false, start: false, reviewApprovals: false, workspaces };
  function register(row: (typeof rows)[number]) {
    hub.register({
      ...row,
      cwd: '/' + row.workspaceId,
      startedBy:
        row.id === 's22'
          ? undefined
          : {
              issuer: principal.issuer,
              subject: row.id === 's7' ? 'other' : principal.subject,
              org: principal.org,
            },
      host: {
        runtime: { exited: new Promise(() => {}), onPresentationFrame: () => () => undefined },
        onPresentationFrame: () => () => undefined,
      } as unknown as HeadlessSessionHost,
    });
  }
  for (const row of rows) register(row);
  for (const workspaceId of new Set(rows.map((row) => row.workspaceId)))
    await hub.serveScope({ scope: 'workspace', workspaceId, workspaceRoot: '/' + workspaceId, onNotice: vi.fn() });
  let admitted = true;
  let team = true;
  const includeCreated = vi.fn(async () => {
    workspaces[0]!.sessionIds.push('new');
    return true;
  });
  const create = vi.spyOn(hub.sessionService, 'create').mockImplementation(async () => {
    register({ id: 'new', workspaceId: 'launch', name: 'new', createdAt: '2025-01-02' });
    return { sessionId: 'new', workspaceId: 'launch', cwd: '/launch' };
  });
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'secret',
    teamMode: () => team,
    teamMember: () => true,
    accountRelay: {
      scope: (caller) => (admitted && caller.grantEpoch === principal.grantEpoch ? grant : undefined),
      includeCreated,
    },
    workspaceHistory: async (id) =>
      rows
        .filter((row) => row.workspaceId === id)
        .map((row) => ({ ...row, firstMessage: row.name, updatedAt: row.createdAt })),
  });
  const request = (path: string, method = 'GET') => fetch(server.url + '/api/' + path, { headers, method });
  try {
    expect(await (await request('health')).json()).toMatchObject({ sessions: 21 });
    const directory = await request('directory');
    const body = await directory.text();
    expect(JSON.parse(body).sessions).toHaveLength(21);
    expect(JSON.parse(body).workspaces).toHaveLength(2);
    expect(body).not.toMatch(/Partner pricing|personal|client/);
    expect(await (await request('workspaces/launch/history')).json()).toMatchObject({ sessions: rows.slice(0, 7) });
    const base = 'workspaces/launch/sessions/';
    expect((await request(base + 's0')).status).toBe(200);
    for (const path of [
      base + 's7',
      base + 'unknown',
      base + 's9',
      base + 's7/file',
      base + 's0/plugins/any',
      'plugins/space/sessions/s7/content',
      'plugins/po/providers/login',
      'network',
      'client-devices',
      'directories',
    ]) {
      expect((await request(path)).status, path).toBe(404);
    }
    expect((await request(base + 's0/submit', 'POST')).status).toBe(403);
    expect((await request('workspaces/launch/sessions', 'POST')).status).toBe(403);
    expect((await request(base + 's0/access', 'PUT')).status).toBe(404);
    expect(create).not.toHaveBeenCalled();
    workspaces[0]!.sessionIds.push('s7');
    expect((await request(base + 's7')).status).toBe(404);
    expect((await request('directory')).headers.get('etag')).toBe(directory.headers.get('etag'));
    workspaces[0]!.sessionIds.shift();
    expect((await request(base + 's0')).status).toBe(404);
    expect((await request('directory')).headers.get('etag')).not.toBe(directory.headers.get('etag'));
    grant.start = true;
    const start = await fetch(server.url + '/api/workspaces/launch/sessions', { method: 'POST', headers, body: '{}' });
    expect(start.status).toBe(201);
    expect(includeCreated).toHaveBeenCalledWith(principal, 'launch', 'new');
    expect((await request(base + 'new')).status).toBe(200);
    expect((await request('ws')).status).toBe(204);
    expect((await request(base + 'new/ws')).status).toBe(204);
    expect(
      (await fetch(server.url + '/api/health', { headers: { ...headers, 'x-po-api-caller-account-relay': '{}' } }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(server.url + '/api/health', { headers: { ...headers, 'x-po-api-caller-access': 'owner' } })).status,
    ).toBe(403);
    expect(
      (await fetch(server.url + '/api/health', { headers: { ...headers, authorization: 'Bearer invalid' } })).status,
    ).toBe(403);
    expect((await request(base + 's7/ws')).status).toBe(404);
    workspaces.push({ workspaceId: 'personal', sessionIds: ['s22'] });
    const personal = 'workspaces/personal/sessions/s22';
    expect((await request(personal)).status).toBe(404);
    team = false;
    expect((await request(personal)).status).toBe(200);
    expect((await request(personal + '/ws')).status).toBe(204);
    expect((await request(personal + '/access', 'PUT')).status).toBe(404);
    expect((await request('workspaces/personal/sessions/s23')).status).toBe(404);
    team = true;
    create.mockImplementationOnce(async () => {
      admitted = false;
      return { sessionId: 'pending', workspaceId: 'launch', cwd: '/launch' };
    });
    const stopped = await fetch(server.url + '/api/workspaces/launch/sessions', {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(stopped.status).toBe(403);
    expect(includeCreated).toHaveBeenCalledTimes(1);
    expect((await request('ws')).status).toBe(403);
    expect((await request('health')).status).toBe(403);
    expect((await fetch(server.url + '/api/health')).status).toBe(200);
  } finally {
    await server.close();
  }
});

it('isolates personal relay prompt receipts by admission and epoch, never by the local host key', async () => {
  const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
  hub.registerWorkspace({ id: 'w', root: '/repo' });
  const lookup = vi.fn(async (_requestId: string, _key: string) => undefined);
  const submitPrompt = vi.fn(async () => ({
    settled: Promise.resolve(),
    ordinaryReceipt: {
      status: 'admitted',
      intent: 'ordinary_prompt',
      receiptId: 'receipt',
      clientRequestId: 'client:1',
    },
  }));
  hub.register({
    id: 's',
    name: 'Session',
    workspaceId: 'w',
    cwd: '/repo',
    createdAt: 'today',
    host: {
      canDispatch: () => true,
      runtime: {
        exited: new Promise(() => {}),
        onPresentationFrame: () => () => undefined,
        lookupPromptReceipt: lookup,
        submitPrompt,
      },
      onPresentationFrame: () => () => undefined,
    } as unknown as HeadlessSessionHost,
  });
  const grant = {
    view: true,
    send: true,
    start: false,
    reviewApprovals: false,
    workspaces: [{ workspaceId: 'w', sessionIds: ['s'] }],
  };
  const server = await serveHeadlessServer({
    headlessHub: hub,
    port: 0,
    protocol: poProtocol,
    originHostId: 'mac',
    token: 'secret',
    accountRelay: { scope: () => grant, includeCreated: vi.fn() },
  });
  try {
    const submit = (stamps: Record<string, string>) =>
      fetch(server.url + '/api/workspaces/w/sessions/s/submit', {
        method: 'POST',
        headers: stamps,
        body: JSON.stringify({ message: 'hello', clientRequestId: 'client:1' }),
      });
    expect((await submit({ authorization: 'Bearer secret' })).status).toBe(200);
    for (const claims of [
      principal,
      { ...principal, deviceAdmissionId: 'tablet' },
      { ...principal, grantEpoch: '2' },
    ]) {
      expect(
        (
          await submit({
            ...headers,
            'x-po-api-caller-device-id': claims.deviceAdmissionId,
            'x-po-api-caller-account-relay': JSON.stringify(claims),
          })
        ).status,
      ).toBe(200);
    }
    expect(new Set(lookup.mock.calls.map(([, key]) => key)).size).toBe(4);
    grant.send = false;
    expect((await submit(headers)).status).toBe(403);
    expect(submitPrompt).toHaveBeenCalledTimes(4);
  } finally {
    await server.close();
  }
});
