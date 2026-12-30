import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Check } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_SOURCES_SERVICE } from '../../src/constants/profileSources';
import route from '../../src/extensions/workspaces/sessions/(backend)/api/profile/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import type { LaunchProfileCatalog } from '../../src/services/launchProfiles/type';
import { createProfileSources } from '../../src/services/profileSources';
import type { ProfileSource } from '../../src/services/profileSources/type';
import { buildSessionContribution, sessionRootValue, testHost, TestScope } from '../support/routeHarness';

const roots: string[] = [];
const SECRET = 'profile-secret-SENTINEL';
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-profiles-'));
  roots.push(root);
  return root;
}
function profile(root: string, name: string, global = false) {
  const base = global ? path.join(root, '.po') : root;
  fs.mkdirSync(path.join(base, 'agents', name), { recursive: true });
  fs.writeFileSync(path.join(base, 'agents', name, 'SOUL.md'), `# ${name} ${SECRET}`);
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    `profiles:\n  entries:\n    ${name}:\n      persona: agents/${name}\n`,
  );
}
async function start(source?: ProfileSource, sessionHome = true) {
  const repoRoot = directory();
  const home = directory();
  const workspaceRoot = directory();
  profile(repoRoot, 'session');
  profile(home, 'personal', true);
  profile(workspaceRoot, 'workspace-only', true);
  const sources = createProfileSources();
  if (source) sources.register('unsendbox', source);
  const context = new TestScope('session');
  const files = createNodePlatform().env(repoRoot);
  context.provide(PROFILE_SOURCES_SERVICE, sources);
  const controller = new AbortController();
  const api = await buildSessionContribution(
    route,
    sessionRootValue({
      agent: { context: { repoRoot, environment: sessionHome ? { HOME: home } : {}, selection: {} } },
      fs: files,
      scope: context,
      host: testHost('session', {
        workspaceId: 'ws-1',
        homeDirectory: workspaceRoot,
        environment: { HOME: workspaceRoot },
      }),
      signal: controller.signal,
    }),
  );
  const handler = api.start({ workspaceRoot, homeDirectory: workspaceRoot } as PoApiContext);
  return { handler, repoRoot, controller, files };
}
const request = (signal?: AbortSignal) => new Request('http://localhost/profiles', { signal });

afterEach(async () => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('session profiles API', () => {
  it('lists the session root, session HOME and workspace-scoped sources, with display fields only', async () => {
    const { handler } = await start({
      list: (scope) =>
        scope?.workspaceId === 'ws-1'
          ? [
              {
                name: 'bo',
                source: 'test:bo',
                files: { 'profile.md': `---\nname: Bo\nrole: Writer\n---\n${SECRET}` },
                icon: 'data:image/png;base64,AAAA',
                contact: 'bo@example.test',
              },
            ]
          : [],
    });
    const response = await handler.fetch(request());
    const text = await response.text();
    const body = JSON.parse(text);
    expect(response.status).toBe(200);
    expect(body).toEqual({
      profiles: [
        {
          name: 'bo',
          sourceId: 'unsendbox',
          identity: { name: 'Bo', icon: 'data:image/png;base64,AAAA', role: 'Writer', contact: 'bo@example.test' },
        },
        { name: 'personal', sourceId: 'files' },
        { name: 'session', sourceId: 'files' },
      ],
      readiness: 'ready',
    });
    const operation = apiContracts.http.find(({ id }) => id === 'profile.profiles')!;
    expect(operation).toMatchObject({ scope: 'session', method: 'GET', authentication: 'owner' });
    expect(Check(operation.responses['200']!.schema!, body)).toBe(true);
    for (const forbidden of [SECRET, 'SOUL.md', 'workspace-only', 'environment', 'repoRoot'])
      expect(text).not.toContain(forbidden);
  });

  it('keeps partial results on a deadline, then discovers contributed profiles on retry', async () => {
    vi.useFakeTimers();
    let loaded = false;
    let enterReadiness!: () => void;
    const enteredReadiness = new Promise<void>((resolve) => {
      enterReadiness = resolve;
    });
    const { handler } = await start({
      list: () => (loaded ? [{ name: 'bo', source: 'test:bo', files: { 'SOUL.md': 'Bo' } }] : []),
      ready: () => {
        enterReadiness();
        return loaded ? Promise.resolve() : new Promise<void>(() => undefined);
      },
    });
    const pending = handler.fetch(request());
    await enteredReadiness;
    await vi.advanceTimersByTimeAsync(10_000);
    const first = (await (await pending).json()) as LaunchProfileCatalog;
    expect(first.readiness).toBe('unavailable');
    expect(first.profiles.map(({ name }: { name: string }) => name)).toEqual(['personal', 'session']);
    loaded = true;
    const next = (await (await handler.fetch(request())).json()) as LaunchProfileCatalog;
    expect(next.readiness).toBe('ready');
    expect(next.profiles.map(({ name }: { name: string }) => name)).toEqual(['bo', 'personal', 'session']);
  });

  it('uses the admitted host home only when session HOME is absent', async () => {
    const { handler, files } = await start(undefined, false);
    const read = vi.spyOn(files, 'readTextFile');
    const body = (await (await handler.fetch(request())).json()) as LaunchProfileCatalog;
    expect(body.profiles.map(({ name }) => name)).toEqual(['session', 'workspace-only']);
    expect(read).toHaveBeenCalled();
  });

  it.each(['request', 'lifetime'] as const)('propagates %s cancellation during async file reads', async (owner) => {
    const { handler, files, controller } = await start();
    const requestOwner = new AbortController();
    let enterRead!: () => void;
    const enteredRead = new Promise<void>((resolve) => {
      enterRead = resolve;
    });
    let releaseRead!: () => void;
    const finishRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    vi.spyOn(files, 'readTextFile').mockImplementationOnce(async () => {
      enterRead();
      await finishRead;
      throw new Error(SECRET);
    });
    const pending = handler.fetch(request(requestOwner.signal));
    const assertion = expect(pending).rejects.toThrow('cancelled');
    await enteredRead;
    (owner === 'request' ? requestOwner : controller).abort(new Error('cancelled'));
    releaseRead();
    await assertion;
  });

  it('keeps file precedence when a source holds the same name', async () => {
    const { handler } = await start({
      list: () => [{ name: 'session', source: 'test:session', files: { 'SOUL.md': 'Duplicate' } }],
    });
    const body = (await (await handler.fetch(request())).json()) as LaunchProfileCatalog;
    expect(body.profiles.find(({ name }: { name: string }) => name === 'session')).toEqual({
      name: 'session',
      sourceId: 'files',
    });
  });

  it('sanitizes source and configuration errors', async () => {
    const { handler, repoRoot } = await start({
      list: () => [],
      ready: async () => {
        throw new Error(SECRET);
      },
    });
    const unavailable = await (await handler.fetch(request())).text();
    expect(unavailable).toContain('unavailable');
    expect(unavailable).not.toContain(SECRET);
    fs.mkdirSync(path.join(repoRoot, '.po'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.po', 'profiles.yaml'), `profiles: [${SECRET}`);
    const bad = await handler.fetch(request());
    expect(bad.status).toBe(500);
    expect(await bad.json()).toEqual({ error: 'Profile configuration is unavailable' });
  });

  it('rejects when the request or route lifetime ends', async () => {
    const { handler, controller } = await start({ list: () => [], ready: () => new Promise<void>(() => undefined) });
    const requestOwner = new AbortController();
    const pending = handler.fetch(request(requestOwner.signal));
    const assertion = expect(pending).rejects.toThrow('left page');
    requestOwner.abort(new Error('left page'));
    await assertion;
    const next = handler.fetch(request());
    const nextAssertion = expect(next).rejects.toThrow('session ended');
    controller.abort(new Error('session ended'));
    await nextAssertion;
  });

  it('prefers configRoot, configHomeDirectory, configEnvironment, returns 503 on unready scope, and maps workspaceKind=session to unscoped', async () => {
    const repoRoot = directory();
    const configRoot = directory();
    const home = directory();
    const configHome = directory();
    const poHome = path.join(directory(), 'custom-po-home');
    profile(repoRoot, 'member-only');
    profile(configRoot, 'workspace-config');
    profile(home, 'persona-home', true);
    fs.mkdirSync(path.join(poHome, 'agents', 'allowlisted'), { recursive: true });
    fs.writeFileSync(path.join(poHome, 'agents', 'allowlisted', 'SOUL.md'), '# allowlisted');
    fs.writeFileSync(
      path.join(poHome, 'profiles.yaml'),
      'profiles:\n  entries:\n    allowlisted:\n      persona: agents/allowlisted\n',
    );

    const seenScopes: Array<unknown> = [];
    let ready = false;
    const sources = createProfileSources();
    sources.register('unsendbox', {
      list: (scope) => {
        seenScopes.push(scope);
        return [{ name: 'bo', source: 'test:bo', files: { 'SOUL.md': 'Bo.' } }];
      },
      ready: async () => undefined,
      isScopeReady: (scope) => (scope?.workspaceId === 'ws-1' ? ready : true),
    });

    const makeHandler = async (workspaceKind?: 'session') => {
      const context = new TestScope('session');
      const files = createNodePlatform().env(configRoot);
      context.provide(PROFILE_SOURCES_SERVICE, sources);
      const controller = new AbortController();
      const factory = {
        scope: context,
        fs: files,
        signal: controller.signal,
        host: testHost('session', {
          workspaceId: 'ws-1',
          ...(workspaceKind ? { workspaceKind } : {}),
          homeDirectory: home,
          environment: { HOME: home },
        }),
        agent: {
          context: {
            repoRoot,
            configRoot,
            configHomeDirectory: configHome,
            configEnvironment: { PO_HOME: poHome },
            environment: { HOME: home, PO_HOME: home },
            selection: {},
          },
          changeSelection: vi.fn(async () => undefined),
          inspectCapabilities: () => ({ ready: true }),
        },
      };
      const api = await buildSessionContribution(route, sessionRootValue(factory));
      return api.start({ workspaceRoot: configRoot, homeDirectory: home } as PoApiContext);
    };

    // Unready workspace scope -> PUT /current for missing profile returns 503, not 404.
    const wsHandler = await makeHandler();
    const putUnready = await wsHandler.fetch(
      new Request('http://localhost/current', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profile: 'bo' }),
      }),
    );
    expect(putUnready.status).toBe(503);

    // Listing uses configRoot + configEnvironment.PO_HOME (not repoRoot or persona HOME).
    ready = true;
    const listRes = await wsHandler.fetch(request());
    const catalog = (await listRes.json()) as LaunchProfileCatalog;
    expect(catalog.profiles.map((p) => p.name)).toEqual(['allowlisted', 'bo', 'workspace-config']);

    // workspaceKind: 'session' resolves unscoped (scope === undefined).
    seenScopes.length = 0;
    const sessionKindHandler = await makeHandler('session');
    const sessionList = await sessionKindHandler.fetch(request());
    expect(sessionList.status).toBe(200);
    expect(seenScopes.every((s) => s === undefined)).toBe(true);
  });
});
