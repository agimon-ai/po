import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
let releaseBrowserTransport: (() => void) | undefined;
beforeEachApiRoutes(() => {
  bindSessionApiWorkspace(() => 'test-workspace');
  // Mocking sealedSession below bypasses its production transport registration.
  releaseBrowserTransport = bindBrowserTransport({ active: () => false, fetch: gateway.fetch });
});
import { serveHeadlessServer } from '@agimon-ai/po-cli/server';
import { builtinApiContract, canonicalContractJson, createApiDocuments } from '@agimon-ai/po-core/apiContracts';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createSession, searchDirectories } from '@agimon-ai/po-web-dashboard';
import Ajv2020 from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/sealedSession', () => ({
  sealedHttpSession: { fetch: gateway.fetch },
}));

const selections = (['host', 'workspace', 'session'] as const).map((scope) => ({
  scope,
  preset: 'copilot',
  activeLayers: [],
  compiled: {
    version: 1 as const,
    generation: 'test',
    fingerprint: 'a'.repeat(64),
    packages: [
      {
        packageName: '@agimon-ai/po-cli',
        packageVersion: 'test',
        scopes: [scope],
        owners: [{ preset: 'copilot', layer: 'default' }],
        contract: builtinApiContract,
      },
    ],
  },
}));
const exported = JSON.parse(canonicalContractJson(createApiDocuments(selections).openapi));
const validator = new Ajv2020({ strict: false });
function accepts(schema: object, value: unknown): boolean {
  return validator.compile({ ...schema, components: exported.components })(value) === true;
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  releaseBrowserTransport?.();
  releaseBrowserTransport = undefined;
  gateway.fetch.mockReset();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function server() {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: {
      create: async () => {
        throw new Error('Agent creation is outside this transport fixture');
      },
      get: () => undefined,
      sessions: () => [],
      closeSession: async () => undefined,
      close: async () => undefined,
    },
    admitWorkspace: async ({ root }) => ({ id: 'test-workspace', root: root ?? '' }),
    createSession: async (request) => ({ sessionId: 'created-session', cwd: request.cwd }),
  });
  await hub.serveScope({
    scope: 'workspace',
    workspaceId: 'test-workspace',
    workspaceRoot: process.cwd(),
    onNotice() {},
  });
  cleanups.push(() => hub.close());
  const listening = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'contract-test',
    directories: { files: createNodePlatform().env(process.cwd()), homeDirectory: process.cwd() },
  });
  cleanups.push(() => listening.close());
  return listening;
}

describe('web client against exported API schemas', () => {
  it('validates the real session-create request and server response', async () => {
    const listening = await server();
    gateway.fetch.mockImplementation(async (target, init) => {
      if (target === '/api/workspaces/test-workspace/sessions/created-session') {
        return new Response(null, { status: 404 });
      }
      const operation =
        target === '/api/workspaces'
          ? exported.paths['/api/workspaces'].post
          : exported.paths['/api/workspaces/{workspaceId}/sessions'].post;
      expect(['/api/workspaces', '/api/workspaces/test-workspace/sessions']).toContain(target);
      expect(init?.method).toBe('POST');
      if (typeof target !== 'string' || typeof init?.body !== 'string')
        throw new Error('Expected a JSON client request');
      expect(accepts(operation.requestBody.content['application/json'].schema, JSON.parse(init.body))).toBe(true);
      const headers = new Headers(init.headers);
      headers.set('x-po-token', 'contract-test');
      const response = await fetch(new URL(target, listening.url), {
        ...init,
        headers,
      });
      expect(response.status).toBe(201);
      expect(
        accepts(operation.responses[response.status].content['application/json'].schema, await response.clone().json()),
      ).toBe(true);
      return response;
    });
    expect(await createSession({ cwd: process.cwd(), name: 'Contract test' })).toEqual({
      sessionId: 'created-session',
    });
    expect(gateway.fetch).toHaveBeenCalledTimes(3);
  });

  it('checks a second real client request and a server error against exported responses', async () => {
    const listening = await server();
    gateway.fetch.mockImplementation(async (target, init) => {
      const operation = exported.paths['/api/directories'].get;
      if (typeof target !== 'string') throw new Error('Expected a root-relative client URL');
      const response = await fetch(new URL(target, listening.url), {
        ...init,
        headers: { 'x-po-token': 'contract-test' },
      });
      expect(
        accepts(operation.responses[response.status].content['application/json'].schema, await response.clone().json()),
      ).toBe(true);
      return response;
    });
    expect(Array.isArray(await searchDirectories('/does-not-exist/'))).toBe(true);
    const refused = await fetch(new URL('/api/workspaces/test-workspace/sessions', listening.url));
    expect(refused.status).toBe(401);
    expect(
      accepts(
        exported.paths['/api/workspaces/{workspaceId}/sessions'].get.responses['401'].content['application/json']
          .schema,
        await refused.json(),
      ),
    ).toBe(true);
  });

  it('detects incompatible client payloads and server response changes', () => {
    const operation = exported.paths['/api/workspaces/{workspaceId}/sessions'].post;
    expect(accepts(operation.requestBody.content['application/json'].schema, { name: 42 })).toBe(false);
    expect(accepts(operation.responses['201'].content['application/json'].schema, { id: 'renamed-field' })).toBe(false);
    expect(accepts(operation.responses['201'].content['application/json'].schema, { sessionId: 42 })).toBe(false);
  });
});
