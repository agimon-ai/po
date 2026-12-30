import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createScaffoldLibrary, type ScaffoldSetSource } from '@agimon-ai/po-scaffold';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiContracts } from '../../src/schemas/apiContracts';
import { createSpaceService } from '../../src/services/space';
import { createSpaceApi, createSpaceHttpApi } from '../../src/services/spaceApi';
import { API_BASE_PATH } from '../../src/types/apiRoutes';

const testPath = createNodePlatform().path;

let home: string;
let personal: string;
let team: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-space-api-'));
  personal = path.join(home, 'personal');
  team = path.join(home, 'team');
  for (const [root, name, content] of [
    [personal, 'plan.md', '# Plan'],
    [personal, 'workflow/run.json', '{"secret":true}'],
    [team, 'shared.md', 'team notes'],
  ] as const) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(root, name), content);
  }
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function spaces(fs = createNodePlatform({ homeDirectory: home }).env(home)) {
  const space = createSpaceService(
    { path: testPath, personal: { root: personal }, usersRoot: path.join(home, 'users') },
    fs,
  );
  space.registerProvider({
    id: 'team',
    label: 'Team',
    capabilities: { moveIn: false },
    resolve: async () => ({ root: team }),
  });
  space.registerProvider({ id: 'private', label: 'Private', resolve: async () => undefined });
  return createSpaceApi(space, fs, { path: testPath });
}

describe('the space API', () => {
  it('passes the original binary stream and conditions through the Space writer', async () => {
    const sha256 = 'a'.repeat(64);
    const writeSpaceStream = vi.fn(async (_target: string, body: ReadableStream<Uint8Array>) => {
      expect(await new Response(body).bytes()).toEqual(new Uint8Array([0, 255]));
      return { size: 2, modifiedAt: 42, sha256 };
    });
    const app = spaces(Object.assign(createNodePlatform({ homeDirectory: home }).env(home), { writeSpaceStream }));
    const request = new Request('http://localhost/content?path=sub/file.bin', {
      method: 'PUT',
      body: new Uint8Array([0, 255]),
      headers: { 'content-length': '2', 'x-expected-sha256': sha256 },
    });
    const buffered = vi.spyOn(request, 'arrayBuffer');
    const response = await app.fetch(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: 'sub/file.bin',
      size: 2,
      modifiedAt: 42,
      sha256,
      etag: `"${sha256}"`,
    });
    expect(buffered).not.toHaveBeenCalled();
    expect(writeSpaceStream).toHaveBeenCalledWith(path.join(personal, 'sub/file.bin'), request.body, {
      createOnly: false,
      expectedSha256: sha256,
      contentLength: 2,
      maxBytes: 32 * 1024 * 1024,
      signal: request.signal,
    });
  });

  it('rejects oversized or unauthorized streams before writing and preserves create conflicts', async () => {
    const writeSpaceStream = vi.fn().mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409 }));
    const app = spaces(Object.assign(createNodePlatform({ homeDirectory: home }).env(home), { writeSpaceStream }));
    const put = (headers: Record<string, string>, query = '') =>
      app.request('/content?path=plan.md' + query, { method: 'PUT', headers, body: 'new' });
    expect((await put({ 'content-length': '33554433' })).status).toBe(413);
    expect((await put({ 'content-length': '-1' })).status).toBe(400);
    expect((await put({}, '&space=private')).status).toBe(404);
    expect(writeSpaceStream).not.toHaveBeenCalled();
    const conflict = await put({ 'x-create-only': 'true' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'exists', path: 'plan.md' });
    expect(writeSpaceStream.mock.calls[0]?.[2]).toMatchObject({ createOnly: true });
  });

  it('lists only the spaces the caller may use, Personal first', async () => {
    const response = await spaces().request('/spaces');
    const body = (await response.json()) as { spaces: { id: string; label: string; kind: string }[] };
    expect(body.spaces.map((s) => ({ id: s.id, label: s.label, kind: s.kind }))).toEqual([
      { id: 'personal', label: 'Personal', kind: 'personal' },
      { id: 'team', label: 'Team', kind: 'provider' },
    ]);
  });

  it("reads Personal by default and a named space's files, keeping workflow records private", async () => {
    const app = spaces();
    expect((await (await app.request('/')).json()) as unknown).toMatchObject({ items: [{ path: 'plan.md' }] });
    expect(await (await app.request('/?space=team')).json()).toMatchObject({ items: [{ path: 'shared.md' }] });
    expect(await (await app.request('/preview?space=team&path=shared.md')).json()).toMatchObject({
      content: 'team notes',
    });
    expect(await (await app.request('/content?path=plan.md')).text()).toBe('# Plan');
    expect((await app.request('/content?path=workflow%2Frun.json')).status).toBe(403);
    expect((await app.request('/preview?path=..%2Fteam%2Fshared.md')).status).toBe(400);
  });

  it('answers unknown and refused spaces the same way', async () => {
    const app = spaces();
    for (const id of ['private', 'missing']) {
      const response = await app.request(`/?space=${id}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'This space is unavailable.' });
    }
  });

  it("shows a verified remote person their own Personal, never the owner's", async () => {
    const app = spaces();
    const stamped = (subject: string) => ({
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'https://id', subject },
        org: 'org',
        device: { keyId: 'device' },
      }),
    });
    const listed = async (headers: Record<string, string>) =>
      ((await (await app.request('/', { headers })).json()) as { items: { path: string }[] }).items.map(
        (item) => item.path,
      );
    expect(await listed({})).toEqual(['plan.md']);
    expect(await listed(stamped('ann'))).toEqual([]);
    expect((await app.request('/content?path=plan.md', { headers: stamped('ann') })).status).toBe(404);
    // A partial stamp names no one, so it reads as the local owner the host already admitted.
    expect(await listed({ 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' })).toEqual([
      'plan.md',
    ]);
  });

  it.each([
    ['unreadable', null],
    ['invalid JSON', '{'],
    ['missing spaces', '{}'],
    ['invalid record', '{"spaces":[{"id":"notes","label":"Notes","createdAt":1},{}]}'],
  ] as const)('refuses to list or overwrite an existing manifest: %s', async (_, content) => {
    const app = spaces(createNodePlatform({ homeDirectory: home }).env(home));
    const root = path.join(home, 'users', '.meta', 'owner');
    const manifest = path.join(root, 'spaces.json');
    mkdirSync(root, { recursive: true });
    if (content === null) mkdirSync(manifest);
    else writeFileSync(manifest, content);

    expect((await app.request('/spaces')).status).toBe(500);
    const response = await app.request('/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'New' }),
    });
    expect(response.status).toBe(503);
    expect(existsSync(path.join(root, 'custom'))).toBe(false);
    if (content !== null) expect(readFileSync(manifest, 'utf8')).toBe(content);
  });

  it('rejects stale writes and deletes, and restores or purges through the trash routes', async () => {
    const fs = createNodePlatform({ homeDirectory: home }).env(home);
    const space = createSpaceService(
      { path: testPath, personal: { root: personal }, usersRoot: path.join(home, 'users') },
      fs,
    );
    const app = createSpaceApi(space, fs, { path: testPath });
    const send = async (method: string, route: string, status: number, init?: RequestInit) => {
      const response = await app.request(route, { ...init, method });
      expect(response.status, `${method} ${route}: ${await response.clone().text()}`).toBe(status);
      return response;
    };
    const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    const created = await send('POST', '/spaces', 201, json({ label: 'Notes' }));
    expect(await created.json()).toMatchObject({ space: { id: 'notes' } });
    await send('PATCH', '/spaces/notes', 200, json({ label: 'Project Notes' }));
    await send('POST', '/folders', 201, json({ space: 'notes', path: 'drafts' }));

    const draft = '/content?space=notes&path=drafts/one.md';
    await send('PUT', draft, 200, { body: 'original', headers: { 'x-create-only': 'true' } });
    await send('PUT', draft, 409, { body: 'stale', headers: { 'x-expected-sha256': '0'.repeat(64) } });
    expect(await (await send('GET', draft, 200)).text()).toBe('original');
    await send('POST', '/rename', 200, json({ space: 'notes', fromPath: 'drafts/one.md', toPath: 'drafts/two.md' }));
    await send(
      'POST',
      '/move',
      200,
      json({ fromSpace: 'notes', fromPath: 'drafts/two.md', toSpace: 'personal', toPath: 'two.md' }),
    );
    const moved = '/content?path=two.md';
    expect(await (await send('GET', moved, 200)).text()).toBe('original');
    const { inventoryDigest } = (await (await send('GET', '/', 200)).json()) as { inventoryDigest: string };
    expect(inventoryDigest).toMatch(/^[a-f0-9]{64}$/u);
    await send('DELETE', `${moved}&expectedInventoryDigest=${'0'.repeat(64)}`, 409);
    expect(await (await send('GET', moved, 200)).text()).toBe('original');
    const removed = await send('DELETE', `${moved}&expectedInventoryDigest=${inventoryDigest}`, 200);
    const { trashEntry } = (await removed.json()) as { trashEntry: { entryId: string } };
    expect(await (await send('GET', '/trash', 200)).json()).toMatchObject({ entries: [trashEntry] });
    await send('GET', moved, 404);
    await send('POST', `/trash/${trashEntry.entryId}/restore`, 200, json({ renameOnConflict: false }));
    expect(await (await send('GET', moved, 200)).text()).toBe('original');
    const deleted = await send('DELETE', '/spaces/notes', 200);
    const { trashEntry: deletedSpace } = (await deleted.json()) as { trashEntry: { entryId: string } };
    await send('DELETE', `/trash/${deletedSpace.entryId}`, 200);
    await send('POST', `/trash/${deletedSpace.entryId}/restore`, 404, json({}));
  });

  it('rejects malformed mutation requests without changing the listing', async () => {
    const app = spaces(createNodePlatform({ homeDirectory: home }).env(home));
    for (const [method, route, body] of [
      ['POST', '/spaces', '{'],
      ['POST', '/spaces', JSON.stringify({ label: '   ' })],
      ['POST', '/spaces', JSON.stringify({ label: 'x'.repeat(81) })],
      ['POST', '/spaces', JSON.stringify({ label: 'first\nsecond' })],
      ['PATCH', '/spaces/personal', '{}'],
      ['POST', '/folders', '{'],
      ['POST', '/rename', '{'],
      ['POST', '/rename', '{"fromPath":"plan.md"}'],
      ['POST', '/move', '{'],
      ['POST', '/move', '{"fromPath":"plan.md"}'],
      ['POST', '/picker-sessions', '{'],
      ['POST', '/picker-sessions', '{"spaceId":"","path":"plan.md"}'],
      ['POST', '/picker-sessions', '{"spaceId":"personal"}'],
      ['POST', '/picker-sessions', '{"spaceId":"personal","path":""}'],
      ['PUT', '/content', 'unexpected'],
      ['DELETE', '/content', undefined],
    ] as const) {
      expect((await app.request(route, { method, body })).status, `${method} ${route}`).toBe(400);
    }
    expect(await (await app.request('/')).json()).toMatchObject({ items: [{ path: 'plan.md' }] });
    expect(
      (
        await app.request('/picker-sessions', {
          method: 'POST',
          body: JSON.stringify({ spaceId: 'personal', path: 'plan.md' }),
        })
      ).status,
    ).toBe(503);
  });

  it('rejects unsafe mutation paths without changing files', async () => {
    const app = spaces(createNodePlatform({ homeDirectory: home }).env(home));
    for (const [path, status] of [
      ['', 400],
      ['/absolute', 400],
      ['drafts//file', 400],
      ['drafts/./file', 400],
      ['../team/shared.md', 400],
      ['drafts\\file', 400],
      ['has\0nul', 400],
      ['workflow/run.json', 403],
    ] as const) {
      const response = await app.request('/folders', { method: 'POST', body: JSON.stringify({ path }) });
      expect(response.status, JSON.stringify(path)).toBe(status);
    }
    expect(await (await app.request('/content?path=plan.md')).text()).toBe('# Plan');
    expect(await (await app.request('/content?space=team&path=shared.md')).text()).toBe('team notes');
  });

  it('denies mutations of read-only and unavailable spaces without touching either file', async () => {
    const app = spaces(createNodePlatform({ homeDirectory: home }).env(home));
    for (const [space, status] of [
      ['team', 403],
      ['private', 404],
    ] as const) {
      const content = `/content?space=${space}&path=shared.md`;
      for (const [method, route, body] of [
        ['POST', '/folders', JSON.stringify({ space, path: 'new-folder' })],
        ['PUT', content, 'replace'],
        ['POST', '/rename', JSON.stringify({ space, fromPath: 'shared.md', toPath: 'other.md' })],
        ['DELETE', content, undefined],
      ] as const) {
        expect((await app.request(route, { method, body })).status, `${method} ${route}`).toBe(status);
      }
    }
    for (const [body, status] of [
      [{ fromSpace: 'team', fromPath: 'shared.md', toSpace: 'personal' }, 403],
      [{ fromPath: 'plan.md', toSpace: 'team' }, 403],
      [{ fromPath: 'plan.md', toSpace: 'private' }, 404],
    ] as const) {
      expect((await app.request('/move', { method: 'POST', body: JSON.stringify(body) })).status).toBe(status);
    }
    expect((await app.request('/?space=private')).status).toBe(404);
    expect(await (await app.request('/content?space=team&path=shared.md')).text()).toBe('team notes');
    expect(await (await app.request('/content?path=plan.md')).text()).toBe('# Plan');
    expect(await (await app.request('/trash')).json()).toEqual({ entries: [] });
  });

  it('preserves files when conditional writes and mutations target missing or existing paths', async () => {
    const app = spaces(createNodePlatform({ homeDirectory: home }).env(home));
    for (const [route, method, init, status] of [
      ['/content?path=plan.md', 'PUT', { headers: { 'x-create-only': 'true' }, body: 'replace' }, 409],
      ['/content?path=missing.md', 'PUT', { headers: { 'x-expected-sha256': '0'.repeat(64) }, body: 'new' }, 404],
      ['/content?path=missing.md', 'DELETE', {}, 404],
      ['/rename', 'POST', { body: JSON.stringify({ fromPath: 'missing.md', toPath: 'plan.md' }) }, 404],
      ['/spaces/missing', 'PATCH', { body: JSON.stringify({ label: 'New name' }) }, 404],
      ['/spaces/missing', 'DELETE', {}, 404],
      ['/trash/missing', 'DELETE', {}, 404],
    ] as const) {
      expect((await app.request(route, { ...init, method })).status, `${method} ${route}`).toBe(status);
    }
    expect(await (await app.request('/content?path=plan.md')).text()).toBe('# Plan');
    expect((await app.request('/content?path=missing.md')).status).toBe(404);
  });
  it('answers on the host mount and declares only host routes', async () => {
    const mounted = mountPackageApi(
      createSpaceHttpApi(
        createSpaceService({
          path: testPath,
          personal: { root: personal },
          usersRoot: path.join(personal, '..', 'users'),
        }),
        undefined,
        { path: testPath },
      ),
      { scope: 'host' },
    );
    expect(mounted.mountPath).toBe(`/api/plugins/${API_BASE_PATH}`);
    expect((await mounted.fetch(`${mounted.mountPath}/spaces`)).status).toBe(200);
    mounted.close();
    const elsewhere = createSpaceHttpApi(undefined, undefined, { path: testPath }).start({
      scope: 'session',
      onNotice: () => undefined,
    });
    expect((await elsewhere.fetch(new Request('http://po.test/spaces') as never)).status).toBe(503);
    expect(new Set(apiContracts.http.map((entry) => entry.scope))).toEqual(new Set(['host']));
  });
});

function templateManifest(destination = 'space', includes = ['seed->{{ title | kebabCase }}.md']) {
  return JSON.stringify({
    boilerplate: [
      {
        name: 'draft',
        description: 'Draft',
        destinations: [destination],
        variables_schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
        includes,
      },
    ],
  });
}

function templateFixture() {
  const fs = createNodePlatform({ homeDirectory: home }).env(home);
  const workbook = new Uint8Array(
    readFileSync(new URL('../../../../../layers/web/po-spreadsheet/tests/fixtures/spike.xlsx', import.meta.url)),
  );
  const scaffoldRoot = path.join(home, 'scaffolds');
  mkdirSync(scaffoldRoot);
  writeFileSync(path.join(scaffoldRoot, 'settings.json'), JSON.stringify({ disabled: ['disabled'] }));
  const sources: ScaffoldSetSource[] = [
    {
      id: 'drafts',
      label: 'Drafts',
      description: '',
      readTemplate: async (file) =>
        file === 'scaffold.yaml' ? templateManifest() : file === 'seed' ? 'Draft: {{ title }}' : '',
    },
    {
      id: 'workbooks',
      label: 'Workbooks',
      description: '',
      readTemplate: async (file) =>
        file === 'scaffold.yaml'
          ? templateManifest('space', ['seed->{{ title | kebabCase }}.xlsx'])
          : file === 'seed'
            ? workbook
            : '',
    },
    ...[
      ['disabled', templateManifest()],
      ['no-space', templateManifest('artifact')],
      ['broken', 'not a scaffold manifest'],
      ['two-files', templateManifest('space', ['seed->a.md', 'seed->b.md'])],
      ['feature', templateManifest().replace('"boilerplate"', '"features"')],
    ].map(([id, yaml]) => ({
      id: id!,
      label: id!,
      description: '',
      readTemplate: async (file: string) => (file === 'scaffold.yaml' ? yaml! : ''),
    })),
  ];
  const library = createScaffoldLibrary({
    path: testPath,
    fs,
    invocation: { runExit: Effect.runPromiseExit },
    directories: async () => ({ host: scaffoldRoot }),
    packaged: () => sources.map((source) => ({ source, origin: 'plugin', owner: 'test' })),
  });
  const makeApp = () => {
    const space = createSpaceService(
      { path: testPath, personal: { root: personal }, usersRoot: path.join(home, 'users') },
      fs,
    );
    space.registerProvider({ id: 'team', label: 'Team', resolve: async () => ({ root: team }) });
    return createSpaceApi(space, fs, { path: testPath, templatesFor: () => library });
  };
  return {
    makeApp,
    workbook,
    setManifest: async (next: string) => {
      await library.save(
        {
          scope: 'host',
          id: 'drafts',
          label: 'Drafts',
          description: 'Draft templates',
          files: {
            'scaffold.yaml': next,
            seed: 'Draft: {{ title }}',
          },
        },
        new AbortController().signal,
      );
    },
  };
}

const templatePost = (app: ReturnType<typeof createSpaceApi>, overrides: Record<string, unknown>) =>
  app.request('/from-template', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      space: 'personal',
      set: 'drafts',
      boilerplate: 'draft',
      variables: { title: 'Quarterly report' },
      ...overrides,
    }),
  });

describe('Space templates', () => {
  it('lists only eligible templates and returns admitted capabilities', async () => {
    const { makeApp } = templateFixture();
    const app = makeApp();
    const response = await app.request('/templates?space=personal');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      writable: true,
      canManage: true,
      templates: [
        { set: 'drafts', name: 'draft', variablesSchema: { required: ['title'] } },
        { set: 'workbooks', name: 'draft' },
      ],
    });
    expect(await (await app.request('/templates?space=team')).json()).toMatchObject({ writable: false });
    expect((await app.request('/templates?space=unknown')).status).toBe(404);
    const headers = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-access': 'member',
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'https://id', subject: 'ann' },
        org: 'org',
        device: { keyId: 'device' },
      }),
    };
    expect(await (await app.request('/templates?space=personal', { headers })).json()).toMatchObject({
      writable: true,
      canManage: false,
    });
  });

  it('previews without writing, rejects unavailable/read-only Spaces, invalid variables and paths', async () => {
    const { makeApp, setManifest } = templateFixture();
    const app = makeApp();
    const send = (overrides: Record<string, unknown>) => templatePost(app, { preview: true, ...overrides });
    expect(await (await send({})).json()).toMatchObject({
      path: 'quarterly-report.md',
      pin: { sourceId: 'drafts', origin: 'plugin', digest: expect.any(String) },
    });
    expect(existsSync(path.join(personal, 'quarterly-report.md'))).toBe(false);
    expect((await send({ space: 'team' })).status).toBe(403);
    expect((await send({ space: 'missing' })).status).toBe(404);
    expect((await send({ variables: { title: 12 } })).status).toBe(400);
    expect((await send({ variables: { title: '?' } })).status).toBe(400);
    await setManifest(templateManifest('space', ['seed->workflow/private.md']));
    expect((await send({})).status).toBe(403);
    await setManifest(templateManifest('space', ['seed->notes/../private.md']));
    expect((await send({})).status).toBe(400);
  });

  it('requires commit intent and refuses a single-file declaration that plans no files', async () => {
    const { makeApp, setManifest } = templateFixture();
    const app = makeApp();
    expect((await app.request('/from-template', { method: 'POST', body: 'null' })).status).toBe(400);
    expect((await templatePost(app, {})).status).toBe(400);
    expect((await templatePost(app, { preview: true, variables: [] })).status).toBe(400);
    await setManifest(templateManifest('space', ['seed->report.md?title=Launch']));
    expect((await app.request('/templates?space=personal')).status).toBe(200);
    for (const intent of [{ preview: true }, { expectedPath: 'report.md' }]) {
      const response = await templatePost(app, intent);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'changed' });
    }
    expect(existsSync(path.join(personal, 'report.md'))).toBe(false);
  });

  it('exclusively creates text and workbook bytes and reports exists without clobbering', async () => {
    const { makeApp, workbook } = templateFixture();
    const app = makeApp();
    expect((await templatePost(app, { expectedPath: 'quarterly-report.md' })).status).toBe(201);
    expect(readFileSync(path.join(personal, 'quarterly-report.md'), 'utf8')).toBe('Draft: Quarterly report');
    const conflict = await templatePost(app, {
      expectedPath: 'quarterly-report.md',
      variables: { title: 'Quarterly Report' },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'exists', path: 'quarterly-report.md' });
    expect(readFileSync(path.join(personal, 'quarterly-report.md'), 'utf8')).toBe('Draft: Quarterly report');
    expect((await templatePost(app, { set: 'workbooks', expectedPath: 'quarterly-report.xlsx' })).status).toBe(201);
    expect(new Uint8Array(readFileSync(path.join(personal, 'quarterly-report.xlsx')))).toEqual(workbook);
  });

  it.each([
    templateManifest('artifact'),
    templateManifest('space', ['seed->a.md', 'seed->b.md']),
    templateManifest('space', ['seed->renamed.md']),
  ])('replans at commit and refuses a changed path or eligibility', async (override) => {
    const { makeApp, setManifest } = templateFixture();
    const app = makeApp();
    const preview = await templatePost(app, { preview: true });
    expect(await preview.json()).toMatchObject({
      path: 'quarterly-report.md',
      pin: { sourceId: 'drafts', origin: 'plugin', digest: expect.any(String) },
    });
    await setManifest(override);
    const result = await templatePost(app, { expectedPath: 'quarterly-report.md' });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ code: 'changed' });
    for (const name of ['quarterly-report.md', 'a.md', 'b.md', 'renamed.md'])
      expect(existsSync(path.join(personal, name))).toBe(false);
  });

  it.each(['template', 'new file'])(
    'races independent local template and %s writers without replacing the winner',
    async (secondWriter) => {
      const { makeApp } = templateFixture();
      const a = makeApp();
      const b = makeApp();
      const target = 'quarterly-report.md';
      const results = await Promise.all([
        templatePost(a, { expectedPath: target }),
        secondWriter === 'template'
          ? templatePost(b, { expectedPath: target, variables: { title: 'Quarterly Report' } })
          : b.request(`/content?path=${target}`, {
              method: 'PUT',
              headers: { 'X-Create-Only': 'true' },
              body: 'New file',
            }),
      ]);
      expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([
        secondWriter === 'new file' && results[1].ok ? 200 : 201,
        409,
      ]);
      expect(readFileSync(path.join(personal, target), 'utf8')).toBe(
        results[0].ok
          ? 'Draft: Quarterly report'
          : secondWriter === 'template'
            ? 'Draft: Quarterly Report'
            : 'New file',
      );
    },
  );
});

it('allows only the exact Space template method and path pairs for teammates', async () => {
  const { memberRouteNeed } = await vi.importActual<{
    memberRouteNeed(method: string, path: string): { kind: string };
  }>('@agimon-ai/po-session/access');
  for (const [route, method] of [
    ['templates', 'GET'],
    ['from-template', 'POST'],
  ] as const) {
    const path = `/api/plugins/space/${route}`;
    expect(memberRouteNeed(method, path)).toEqual({ kind: 'allow' });
    for (const other of ['GET', 'POST', 'HEAD', 'PUT', 'DELETE'].filter((other) => other !== method)) {
      expect(memberRouteNeed(other, path)).toEqual({ kind: 'deny' });
    }
    expect(memberRouteNeed(method, `${path}/extra`)).toEqual({ kind: 'deny' });
  }
});
