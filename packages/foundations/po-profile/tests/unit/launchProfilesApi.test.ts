import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Check } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_SOURCES_SERVICE } from '../../src/constants/profileSources';
import homeRoute from '../../src/extensions/(backend)/api/profile/route.server';
import route from '../../src/extensions/workspaces/(backend)/api/profile/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import { createProfileSources, readProfileSources } from '../../src/services/profileSources';
import { buildHostLevelRoute, testHost, TestScope } from '../support/routeHarness';

const SECRET = 'route-secret-SENTINEL';
const roots: string[] = [];

function workspaceRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-launch-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'agents', 'writer'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'writer', 'profile.md'), `# Writer ${SECRET}`);
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    `profiles:\n  entries:\n    writer:\n      persona: agents/writer\n      env:\n        API_TOKEN: ${SECRET}\n`,
  );
  return root;
}

async function start(
  configure?: (sources: NonNullable<ReturnType<typeof readProfileSources>>) => void,
  overrides: Partial<PoApiContext> = {},
  scope: 'workspace' | 'host' = 'workspace',
  environment: Record<string, string> = {},
) {
  const context = new TestScope(scope);
  const sources = createProfileSources();
  context.provide(PROFILE_SOURCES_SERVICE, sources);
  configure?.(sources);
  const root = workspaceRoot();
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-home-'));
  roots.push(homeDirectory);
  const selected = scope === 'host' ? homeRoute : route;
  const api = await buildHostLevelRoute(selected, {
    scope: context,
    fs: createNodePlatform().env(root),
    host: testHost(scope, { environment }),
  });
  expect(api.basePath).toBe('profile');
  return api.start({
    scope,
    workspaceId: 'ws-1',
    workspaceRoot: root,
    homeDirectory,
    ...overrides,
  } as PoApiContext);
}

const request = (pathname = '/launch-profiles', method = 'GET') =>
  new Request(`http://localhost${pathname}`, { method });

afterEach(async () => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('launch profiles API', () => {
  it('lists only trusted Home files and global sources, preserving the workspace catalog shape', async () => {
    const home = workspaceRoot();
    // A Home entry is resolved under ~/.po, not under a workspace.
    fs.renameSync(path.join(home, 'agents'), path.join(home, '.po', 'agents'));
    const handler = await start(
      (sources) =>
        sources.register('mail', {
          list: (scope) =>
            scope?.workspaceId === undefined
              ? [{ name: 'bo', source: 'test:bo', files: { 'SOUL.md': SECRET } }]
              : [{ name: 'workspace-only', source: 'test:workspace', files: { 'SOUL.md': SECRET } }],
          ready: async (scope) => {
            expect(scope).toEqual({});
          },
        }),
      { homeDirectory: home },
      'host',
    );

    const response = await handler.fetch(request('/launch-profiles?workspaceRoot=/untrusted&homeDirectory=/untrusted'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({
      profiles: [
        { name: 'bo', sourceId: 'mail' },
        { name: 'writer', sourceId: 'files' },
      ],
      readiness: 'ready',
    });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    const operation = apiContracts.http.find(({ id }) => id === 'profile.homeLaunchProfiles')!;
    expect(operation).toMatchObject({
      scope: 'host',
      method: 'GET',
      path: '/launch-profiles',
      authentication: 'owner',
    });
    expect(Check(operation.responses['200']!.schema!, body)).toBe(true);
    handler.close();
  });

  it('lists Home profiles from PO_HOME, not from $HOME/.po, so every listed profile can launch', async () => {
    const home = workspaceRoot();
    // $HOME/.po lists writer, but this host's Po home is elsewhere and lists only its own persona.
    const poHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-po-home-'));
    roots.push(poHome);
    fs.mkdirSync(path.join(poHome, 'agents', 'planner'), { recursive: true });
    fs.writeFileSync(path.join(poHome, 'agents', 'planner', 'SOUL.md'), 'Plan.');
    fs.writeFileSync(path.join(poHome, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    // The config reader takes the global layer from the process, as the coordinator check does.
    vi.stubEnv('PO_HOME', poHome);
    const handler = await start(undefined, { homeDirectory: home }, 'host', { PO_HOME: poHome });
    expect(await (await handler.fetch(request())).json()).toEqual({
      profiles: [{ name: 'planner', sourceId: 'files' }],
      readiness: 'ready',
    });
    handler.close();
    vi.unstubAllEnvs();
  });

  it('keeps available Home profiles when a global source fails', async () => {
    const handler = await start(
      (sources) =>
        sources.register('mail', {
          list: () => [{ name: 'bo', source: 'test:bo', files: { 'SOUL.md': SECRET } }],
          ready: async () => {
            throw new Error(SECRET);
          },
        }),
      {},
      'host',
    );
    const response = await handler.fetch(request());
    expect(await response.json()).toEqual({ profiles: [{ name: 'bo', sourceId: 'mail' }], readiness: 'unavailable' });
    handler.close();
  });

  it('rejects Home catalog writes and missing trusted Home, and sanitizes configuration failures', async () => {
    const missing = await start(undefined, { homeDirectory: undefined }, 'host');
    expect((await missing.fetch(request())).status).toBe(503);
    const post = await missing.fetch(request('/launch-profiles', 'POST'));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
    missing.close();

    const home = workspaceRoot();
    fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), `profiles: [${SECRET}`);
    const broken = await start(undefined, { homeDirectory: home }, 'host');
    const response = await broken.fetch(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Profile configuration is unavailable' });
    broken.close();
  });

  it('cancels waiting for global sources with the Home request', async () => {
    const handler = await start(
      (sources) =>
        sources.register('mail', {
          list: () => [],
          ready: () => new Promise<void>(() => undefined),
        }),
      {},
      'host',
    );
    const controller = new AbortController();
    const pending = handler.fetch(new Request('http://localhost/launch-profiles', { signal: controller.signal }));
    const assertion = expect(pending).rejects.toThrow();
    controller.abort(new Error('cancelled'));
    await assertion;
    handler.close();
  });

  it('is a workspace contract the owner may read', () => {
    const operation = apiContracts.http.find(({ id }) => id === 'profile.launchProfiles');

    expect(operation).toMatchObject({
      scope: 'workspace',
      basePath: 'profile',
      path: '/launch-profiles',
      method: 'GET',
      authentication: 'owner',
    });
  });

  it('lists file and contributed profiles for the mounted workspace and matches its contract', async () => {
    const handler = await start((sources) =>
      sources.register('mail', {
        list: (scope) =>
          scope?.workspaceId === 'ws-1' ? [{ name: 'bo', source: 'test:bo', files: { 'SOUL.md': 'Bo.' } }] : [],
        ready: async () => undefined,
      }),
    );

    const response = await handler.fetch(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      profiles: [
        { name: 'bo', sourceId: 'mail' },
        { name: 'writer', sourceId: 'files' },
      ],
      readiness: 'ready',
    });
    const operation = apiContracts.http.find(({ id }) => id === 'profile.launchProfiles')!;
    expect(Check(operation.responses['200']!.schema!, body)).toBe(true);
    handler.close();
  });

  it('answers unavailable with the available profiles when a source fails, never leaking its error', async () => {
    const handler = await start((sources) =>
      sources.register('mail', {
        list: () => [],
        ready: async () => {
          throw new Error(SECRET);
        },
      }),
    );

    const response = await handler.fetch(request());
    const text = await response.text();

    expect(JSON.parse(text)).toEqual({ profiles: [{ name: 'writer', sourceId: 'files' }], readiness: 'unavailable' });
    expect(text).not.toContain('SENTINEL');
    handler.close();
  });

  it('never exposes environment, persona text or paths, bindings or secrets', async () => {
    const handler = await start();

    const text = await (await handler.fetch(request())).text();

    for (const leaked of [SECRET, 'API_TOKEN', 'agents/writer', 'persona', 'integration', 'env']) {
      expect(text).not.toContain(leaked);
    }
    handler.close();
  });

  it('rejects other paths and methods, and a mount without a workspace', async () => {
    const handler = await start();

    expect((await handler.fetch(request('/unknown'))).status).toBe(404);
    const post = await handler.fetch(request('/launch-profiles', 'POST'));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
    handler.close();

    const unmounted = await start(undefined, { workspaceRoot: undefined });
    expect((await unmounted.fetch(request())).status).toBe(404);
    unmounted.close();
  });

  it('stops waiting when the request is cancelled', async () => {
    const handler = await start((sources) =>
      sources.register('mail', { list: () => [], ready: () => new Promise<void>(() => undefined) }),
    );
    const controller = new AbortController();
    const pending = handler.fetch(new Request('http://localhost/launch-profiles', { signal: controller.signal }));
    const assertion = expect(pending).rejects.toThrow();

    controller.abort(new Error('cancelled'));

    await assertion;
    handler.close();
  });
});
