import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { HeadlessHub, HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';

import { createSessionMcpActivityStore } from '../../../src/services/sessionMcpActivity';
import {
  fileSystemSessionMcpDirectories,
  fileSystemSessionMcpFiles,
} from '../../../src/services/sessionMcpFiles/fileSystem';
import {
  createSessionMcpRegistrationStore as createRawRegistrationStore,
  type SessionMcpRegistrationStoreOptions,
} from '../../../src/services/sessionMcpRegistrationStore';
import {
  createSessionMcpRoutes as createRawRoutes,
  type SessionMcpRoutesOptions,
} from '../../../src/services/sessionMcpRoutes';
import { parseSessionMcpRemoteAccessAction } from '../../../src/types/remoteAccessAction';

const testPlatform = createNodePlatform();
const testPath = testPlatform.path;
const testEnv = new NodeExecutionEnv({ cwd: tmpdir() });
const testFiles = fileSystemSessionMcpFiles(testPath, testEnv);
const testDirectories = fileSystemSessionMcpDirectories(testEnv);
const createSessionMcpRegistrationStore = (options: SessionMcpRegistrationStoreOptions) =>
  createRawRegistrationStore({ files: testFiles, ...options });
const createSessionMcpRoutes = (options: SessionMcpRoutesOptions) =>
  createRawRoutes({ hostCrypto: testPlatform.hostCrypto, directories: testDirectories, ...options });

const ORIGIN = 'https://po.example.test';

function makeHub(sessions: HeadlessHubSession[]): HeadlessHub {
  return {
    snapshot: () => sessions,
    session: (id: string) => sessions.find((s) => s.id === id),
    onEvent: () => () => undefined,
    bumpRevision: () => undefined,
  } as unknown as HeadlessHub;
}

function makeSession(id: string, workspaceId: string, name: string): HeadlessHubSession {
  const surface = {
    revision: 1,
    tools: [
      {
        name: 'echo',
        label: 'Echo',
        description: 'Echo text',
        parameters: Type.Object({ text: Type.String() }),
      },
    ],
    skills: [{ name: 'howto', description: 'How to use', uri: 'skill://howto' }],
  };
  return {
    id,
    workspaceId,
    name,
    host: {
      mcpSurface: {
        readSurface: () => surface,
        invokeTool: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
        readSkill: () => '# Howto',
      },
    },
  } as unknown as HeadlessHubSession;
}

describe('Session MCP UX & atomic reservation contracts', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('supports optional client name across url_token, api_key, and session-scoped OAuth', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'po-mcp-ux-'));
    dirs.push(dir);
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir: dir });
    const hub = makeHub([makeSession('s1', 'ws1', 'Main')]);
    const routes = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub,
      publicOrigin: () => ORIGIN,
      registrationStore: store,
    });

    const create = async (body: Record<string, unknown>) => {
      const res = await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      expect(res?.status).toBe(201);
      return ((await res!.json()) as { client: { name: string } }).client;
    };

    const urlClient = await create({
      authMethod: 'url_token',
      scope: 'session',
      routing: 'single_session',
      name: '  ChatGPT\u0007 Web  ',
    });
    expect(urlClient.name).toBe('ChatGPT Web');

    const keyClient = await create({
      authMethod: 'api_key',
      scope: 'session',
      routing: 'single_session',
      name: 'Claude Desktop',
    });
    expect(keyClient.name).toBe('Claude Desktop');

    const oauthClient = await create({
      redirectUri: 'https://client.example.test/cb',
      scope: 'session',
      routing: 'single_session',
      name: 'Cursor IDE',
    });
    expect(oauthClient.name).toBe('Cursor IDE');

    await routes.close();
  });

  it('enforces reviewed DELETE preconditions (409 STALE_DELETE_REVIEW) and move impactToken (409 STALE_CLIENT_IMPACT)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'po-mcp-ux-'));
    dirs.push(dir);
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir: dir });
    const hub = makeHub([makeSession('s1', 'ws1', 'Source'), makeSession('s2', 'ws1', 'Dest')]);
    const routes = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub,
      publicOrigin: () => ORIGIN,
      registrationStore: store,
    });

    const srvRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/mcp-servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetSessionId: 's1' }),
      }),
    );
    const { server } = (await srvRes!.json()) as { server: { serverId: string; bindingRevision: number } };

    // Attach client A
    const c1Res = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authMethod: 'url_token',
          scope: 'session',
          routing: 'single_session',
          serverId: server.serverId,
        }),
      }),
    );
    const c1 = ((await c1Res!.json()) as { client: { clientId: string } }).client;

    // Preview move to s2
    const previewRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/mcp-servers/${server.serverId}/move-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destinationSessionId: 's2' }),
      }),
    );
    const { preview } = (await previewRes!.json()) as {
      preview: { bindingRevision: number; impactToken: string; destination: { revision: number } };
    };
    expect(preview.impactToken).toMatch(/^[a-f0-9]{64}$/);

    // Add OAuth client B after preview -> move with old impactToken must fail 409 STALE_CLIENT_IMPACT
    const c2Res = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          redirectUri: 'https://oauth.example.test/cb',
          scope: 'session',
          routing: 'single_session',
          serverId: server.serverId,
        }),
      }),
    );
    const c2 = ((await c2Res!.json()) as { client: { clientId: string } }).client;

    const staleMove = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/mcp-servers/${server.serverId}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationSessionId: 's2',
          expectedBindingRevision: preview.bindingRevision,
          expectedDestinationRevision: preview.destination.revision,
          expectedImpactToken: preview.impactToken,
        }),
      }),
    );
    expect(staleMove?.status).toBe(409);
    expect(await staleMove!.json()).toMatchObject({ code: 'STALE_CLIENT_IMPACT' });

    // Same-count client replacement before DELETE -> 409 STALE_DELETE_REVIEW
    const staleDel = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/mcp-servers/${server.serverId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedBindingRevision: server.bindingRevision,
          expectedClientIds: [c1.clientId, 'replaced-other-client'],
        }),
      }),
    );
    expect(staleDel?.status).toBe(409);
    expect(await staleDel!.json()).toMatchObject({ code: 'STALE_DELETE_REVIEW' });
    expect(store.isDeletedServer(server.serverId)).toBe(false);

    // Matching reviewed clients succeeds
    const okDel = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/mcp-servers/${server.serverId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedBindingRevision: server.bindingRevision,
          expectedClientIds: [c1.clientId, c2.clientId],
        }),
      }),
    );
    expect(okDel?.status).toBe(200);
    expect(store.isDeletedServer(server.serverId)).toBe(true);

    await routes.close();
  });

  it('isolates direct_session activity connections with distinct prefixes and retains history on revoke', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'po-mcp-ux-'));
    dirs.push(dir);
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir: dir });
    const platform = createNodePlatform();
    const activityStore = await createSessionMcpActivityStore(dir, undefined, {
      path: testPath,
      fs: platform.env(dir),
      sqlite: platform.sqlite,
    });
    const hub = makeHub([makeSession('s1', 'ws1', 'Direct')]);
    const routes = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub,
      publicOrigin: () => ORIGIN,
      registrationStore: store,
      activityStore,
    });

    const c1 = (
      (await (await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            authMethod: 'url_token',
            scope: 'session',
            routing: 'single_session',
            name: 'Client Alpha',
            toolPrefix: 'alpha',
          }),
        }),
      ))!.json()) as { client: { clientId: string } }
    ).client;

    const c2 = (
      (await (await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            authMethod: 'api_key',
            scope: 'session',
            routing: 'single_session',
            name: 'Client Beta',
            toolPrefix: 'beta',
          }),
        }),
      ))!.json()) as { client: { clientId: string } }
    ).client;

    const actRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/activity`, { method: 'GET' }),
    );
    expect(actRes?.status).toBe(200);
    const snap = (await actRes!.json()) as {
      mode: string;
      enabled: boolean;
      exportCatalog: { tools: { name: string }[]; skills: { name: string }[] };
      connections: { clientId: string; name: string; toolPrefix?: string }[];
    };
    expect(snap.mode).toBe('direct_session');
    expect(snap.enabled).toBe(true);
    expect(snap.exportCatalog.tools.some((t) => t.name === 'echo')).toBe(true);
    expect(snap.exportCatalog.skills.some((s) => s.name === 'howto')).toBe(true);
    expect(snap.connections).toHaveLength(2);
    expect(snap.connections.find((c) => c.clientId === c1.clientId)?.toolPrefix).toBe('alpha');
    expect(snap.connections.find((c) => c.clientId === c2.clientId)?.toolPrefix).toBe('beta');

    // Revoke client 1 -> disappears from connections[] while client 2 remains
    await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/clients/${c1.clientId}`, { method: 'DELETE' }),
    );
    const afterRevoke = (await (await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws1/sessions/s1/mcp/activity`, { method: 'GET' }),
    ))!.json()) as { connections: { clientId: string }[] };
    expect(afterRevoke.connections.map((c) => c.clientId)).toEqual([c2.clientId]);

    await routes.close();
  });

  it('rejects malformed session-mcp.remote-access-action fills at install time via parse', () => {
    expect(
      parseSessionMcpRemoteAccessAction({ label: 'Open Remote Access', open: async () => ({ outcome: 'closed' }) }),
    ).not.toBeNull();
    expect(parseSessionMcpRemoteAccessAction(null)).toBeNull();
    expect(parseSessionMcpRemoteAccessAction({ label: '   ', open: async () => ({ outcome: 'closed' }) })).toBeNull();
    expect(
      parseSessionMcpRemoteAccessAction({ label: 'Bad\u0000', open: async () => ({ outcome: 'closed' }) }),
    ).toBeNull();
    expect(parseSessionMcpRemoteAccessAction({ label: 'No fn', open: 'not-a-fn' })).toBeNull();
  });
});
