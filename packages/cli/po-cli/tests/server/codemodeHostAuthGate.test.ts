import { createCodemodeRegistry, createCodemodeTools, createScriptInspectApi } from '@agimon-ai/po-codemode';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoIsolateService } from '@agimon-ai/po-core/platform';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serveHeadlessServer, type HeadlessServer } from '../../src/builders/server/headlessServer';

const ISSUER = 'https://team.example';
const ORG = 'team';
const TOKEN = 'secret';
const WORKSPACE = 'ws-1';
const SESSION_ID = 's-owner';

function stamps(subject: string, access: 'owner' | 'member' = 'member'): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': `device-${subject}`,
    'x-po-api-caller-step-up': 'not-required',
    'x-po-api-caller-access': access,
    'x-po-api-caller-federation': JSON.stringify({
      principal: { issuer: ISSUER, subject },
      org: ORG,
      device: { keyId: `key-${subject}` },
    }),
  };
}

function fakeSessionHost(): HeadlessSessionHost {
  const runtime = {
    exited: new Promise<number>(() => undefined),
    readEntries: vi.fn(async () => ({ entries: [], leafId: null })),
    readState: vi.fn(async () => ({
      sessionId: SESSION_ID,
      model: { provider: 'test', id: 'model' },
      thinkingLevel: 'off',
      isStreaming: false,
    })),
    readLifecycle: vi.fn(async () => ({ revision: 0, operation: null, paused: false, queue: [] })),
    submitPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    prompt: vi.fn(async () => undefined),
    onPresentationFrame: () => () => undefined,
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    getSessionStats: async () => ({}),
    agentLocked: () => true,
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    runtime,
    host: undefined,
    preparePackages: () => undefined,
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: vi.fn(async () => undefined),
  } as unknown as HeadlessSessionHost;
}

const servers: HeadlessServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('mounted host auth gate for codemode script inspect API', () => {
  it('enforces 200/401/404, Cache-Control: no-store, and view-only Stop refusal through serveHeadlessServer', async () => {
    let releaseScript!: () => void;
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        (request.globals.console as { log(msg: string): void }).log('inspect me');
        await new Promise<void>((resolve) => {
          releaseScript = resolve;
        });
        return { ok: true, value: 'done' };
      },
    };
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
    });
    const api = createScriptInspectApi(tools);
    const handler = api.start({
      scope: 'session',
      sessionId: SESSION_ID,
      cwd: '/repo',
      environment: {},
      onNotice: () => undefined,
    });

    const members = new Set(['owner', 'viewer', 'outsider']);
    const shares = new Map<string, { visibility: 'private' | 'team'; view: string[]; interact: string[] }>();

    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      requestSessionApi: async (_scope, req) => {
        if (req.basePath !== 'codemode') return Response.json({ error: 'not found' }, { status: 404 });
        return handler.fetch(
          new Request(`http://po.local${req.path}`, {
            method: req.method,
            headers: req.headers,
          }),
        );
      },
    });
    const host = fakeSessionHost();
    hub.register({
      workspaceId: WORKSPACE,
      id: SESSION_ID,
      name: 'Owner session',
      cwd: '/repo',
      createdAt: '2026-12-07T00:00:00.000Z',
      startedBy: { issuer: ISSUER, subject: 'owner', org: ORG },
      host,
    });
    await hub.serveScope({ scope: 'workspace', workspaceId: WORKSPACE, workspaceRoot: '/repo', onNotice: vi.fn() });

    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: TOKEN,
      teamMode: () => true,
      teamMember: (person) => person.issuer === ISSUER && person.org === ORG && members.has(person.subject),
      sessionShares: {
        get: (sessionId) => shares.get(sessionId) as never,
        set: async (sessionId, share) => {
          shares.set(sessionId, share as never);
          return true;
        },
      },
    });
    servers.push(server);

    try {
      const started = await tools.exec.execute(
        'bg-1',
        { code: '// Mounted inspect test', background: true },
        undefined,
        undefined,
        {
          sessionId: SESSION_ID,
          cwd: '/repo',
          environment: {},
          caller: 'main',
          session: { admitMessage: vi.fn(async () => undefined) },
          client: { notify: vi.fn(async () => undefined) },
        } as never,
      );
      const { id } = started.details as { id: string };
      const inspectUrl = `${server.url}/api/workspaces/${WORKSPACE}/sessions/${SESSION_ID}/plugins/codemode/scripts/${id}`;
      const promptUrl = `${server.url}/api/workspaces/${WORKSPACE}/sessions/${SESSION_ID}/prompt`;

      // Unauthenticated -> 401
      const unauth = await fetch(inspectUrl);
      expect(unauth.status).toBe(401);

      // Unshared teammate -> 404 (session not found)
      const outsiderRes = await fetch(inspectUrl, { headers: stamps('outsider') });
      expect(outsiderRes.status).toBe(404);

      // Owner -> 200 with Cache-Control: no-store
      const ownerRes = await fetch(inspectUrl, { headers: stamps('owner', 'owner') });
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.headers.get('cache-control')).toBe('no-store');
      expect(await ownerRes.json()).toMatchObject({
        unchanged: false,
        phase: 'live',
        script: { id, status: 'running', inspectable: true },
      });

      // Share session as view-only with 'viewer'
      shares.set(SESSION_ID, { visibility: 'private', view: ['viewer'], interact: [] });

      // Viewer GET -> 200 with Cache-Control: no-store
      const viewerRes = await fetch(inspectUrl, { headers: stamps('viewer') });
      expect(viewerRes.status).toBe(200);
      expect(viewerRes.headers.get('cache-control')).toBe('no-store');

      // Viewer attempting Stop via prompt -> 403 refused!
      const stopAttempt = await fetch(promptUrl, {
        method: 'POST',
        headers: { ...stamps('viewer'), 'content-type': 'application/json' },
        body: JSON.stringify({ message: `/background-scripts-stop ${id}` }),
      });
      expect(stopAttempt.status).toBe(403);

      // Removed member -> 401
      members.delete('viewer');
      const revokedRes = await fetch(inspectUrl, { headers: stamps('viewer') });
      expect(revokedRes.status).toBe(401);
    } finally {
      releaseScript?.();
      handler.close();
      await tools.dispose();
    }
  });
});
