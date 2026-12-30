import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { createNodePlatform, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  createAuthorApi,
  createAuthorSessionApi,
  createAuthorPackageApi,
} from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorApi';
import { createAuthorFeedbackLedger } from '../../src/services/authorFeedbackLedger';
import { routes } from '../../src/types/apiRoutes';
import { API_BASE_PATH } from '../../src/types/authorApi';

const PACKAGE_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const nodeFileSystem = createNodePlatform().env(PACKAGE_ROOT);
const invocation = { runExit: Effect.runPromiseExit };
const api = createAuthorPackageApi(path, nodeGuardedFiles, nodeFileSystem, invocation);

describe('the author API', () => {
  it('shares browser registration between the REST API and the tool catalog', async () => {
    const session = createAuthorSessionApi(
      PACKAGE_ROOT,
      's1',
      { HOME: PACKAGE_ROOT },
      undefined,
      undefined,
      undefined,
      {
        path,
        guardedFiles: nodeGuardedFiles,
        invocation,
      },
    );
    const mounted = mountPackageApi(session.api, { scope: 'session', sessionId: 's1', cwd: PACKAGE_ROOT });
    const post = (route: string, value: unknown) =>
      mounted.fetch(`/api/plugins/author/bridge/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    try {
      expect(await session.catalog.open('README.md', undefined, 'review')).toMatchObject({
        alias: 'review',
        status: 'opening',
      });
      const registered = (await (
        await post('register', { alias: 'review', bindingId: 'browser', generation: 1 })
      ).json()) as {
        ownerToken: string;
      };
      await post('catalog', {
        alias: 'review',
        bindingId: 'browser',
        generation: 1,
        ownerToken: registered.ownerToken,
        tools: [
          { name: 'inspect', label: 'Inspect', description: 'Read the document', inputSchema: { type: 'object' } },
        ],
      });
      const catalog = await session.catalog.describe(undefined, 'review');
      expect(catalog.tools.map((tool) => tool.name)).toEqual(['inspect']);
      expect(catalog.catalogToken).toEqual(expect.any(String));
      expect(await session.catalog.open('README.md', undefined, 'alternate')).toMatchObject({
        path: 'README.md',
        alias: 'review',
        reused: true,
        byteLength: expect.any(Number),
      });
      await expect(session.catalog.open('../package.json')).rejects.toThrow('outside');
    } finally {
      mounted.close();
    }
  });
  it('publishes the open canvases at start and after every open', async () => {
    const published: unknown[] = [];
    const session = createAuthorSessionApi(
      PACKAGE_ROOT,
      's1',
      { HOME: PACKAGE_ROOT },
      (canvases) => published.push(canvases),
      undefined,
      undefined,
      { path, guardedFiles: nodeGuardedFiles, invocation },
    );
    expect(published).toEqual([[]]);
    await session.catalog.open('README.md', undefined, 'review');
    expect(published.at(-1)).toEqual([{ alias: 'review', path: 'README.md' }]);
  });
  it('uses admitted artifact storage for both mounted and composed document APIs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-api-'));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'process-store');
    try {
      for (const name of ['first', 'second']) {
        const environment = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, name) };
        const artifacts = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 'shared-id');
        await fs.mkdir(artifacts, { recursive: true });
        const content = `# ${name} session`;
        await fs.writeFile(path.join(artifacts, 'slides.md'), content);
        const session = createAuthorSessionApi(root, 'shared-id', environment, undefined, undefined, nodeFileSystem, {
          path,
          invocation,
        });
        for (const owner of [api, session.api]) {
          const mounted = mountPackageApi(owner, { scope: 'session', sessionId: 'shared-id', cwd: root, environment });
          try {
            const post = (body: unknown) =>
              mounted.fetch(`/api/plugins/author${routes.documentsOpen.path}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              });
            const opened = await post({ path: 'artifact:slides.md' });
            expect(opened.status).toBe(200);
            expect(await opened.json()).toMatchObject({ byteLength: Buffer.byteLength(content) });
            const parsed = await post({ path: 'artifact:slides.md', format: 'markdown-slides' });
            expect(parsed.status).toBe(200);
            expect(await parsed.text()).toContain(content);
          } finally {
            mounted.close();
          }
        }
      }
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reads exact bytes and conditionally saves text and binary through the session-owned API', async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'author-file-')));
    const file = path.join(cwd, 'file.txt');
    const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const app = createAuthorApi({
      cwd,
      sessionId: 'bound-session',
      environment: { HOME: cwd },
      path,
      guardedFiles: nodeGuardedFiles,
      invocation,
    });
    const get = () => app.request('/file?path=file.txt');
    const put = (body: string | Uint8Array, expected = digest('original')) =>
      app.request('/file?path=file.txt', {
        method: 'PUT',
        headers: { 'X-Expected-SHA256': expected },
        body: typeof body === 'string' ? body : Buffer.from(body),
      });
    try {
      await fs.writeFile(file, 'original');
      const read = await get();
      expect(read.status).toBe(200);
      const bytes = new Uint8Array(await read.arrayBuffer());
      expect(Buffer.from(bytes).toString()).toBe('original');
      expect(read.headers.get('X-File-SHA256')).toBe(digest(bytes));
      const saved = await put('text');
      expect(saved.status).toBe(204);
      expect(saved.headers.get('X-File-SHA256')).toBe(digest('text'));
      expect(await fs.readFile(file, 'utf8')).toBe('text');
      const stale = await put('stale');
      expect(stale.status).toBe(409);
      expect(await fs.readFile(file, 'utf8')).toBe('text');
      const binary = Uint8Array.from([0, 255, 128, 1, 10]);
      expect((await put(binary, digest('text'))).status).toBe(204);
      const binaryRead = await get();
      expect(binaryRead.headers.get('X-File-SHA256')).toBe(digest(binary));
      expect(new Uint8Array(await binaryRead.arrayBuffer())).toEqual(binary);
      const parallel = await Promise.all([put('one', digest(binary)), put('two', digest(binary))]);
      expect(parallel.map((response) => response.status).sort((a, b) => a - b)).toEqual([204, 409]);
      expect(['one', 'two']).toContain(await fs.readFile(file, 'utf8'));
      expect((await app.request('/file?path=file.txt', { method: 'PUT', body: 'no digest' })).status).toBe(400);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it('refuses artifact saves by prefix and absolute path, traversal, and oversized bodies', async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'author-file-')));
    const environment = { HOME: cwd, PI_CODING_AGENT_DIR: path.join(cwd, 'storage') };
    const artifact = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 'bound-session', 'note.txt');
    const app = createAuthorApi({
      cwd,
      sessionId: 'bound-session',
      environment,
      path,
      guardedFiles: nodeGuardedFiles,
      fileSystem: nodeFileSystem,
      invocation,
    });
    const put = (requested: string, body = 'no') =>
      app.request(`/file?path=${encodeURIComponent(requested)}`, {
        method: 'PUT',
        headers: { 'X-Expected-SHA256': 'a'.repeat(64) },
        body,
      });
    try {
      await fs.mkdir(path.dirname(artifact), { recursive: true });
      await fs.writeFile(artifact, 'artifact original');
      await fs.writeFile(path.join(cwd, 'file.txt'), 'workspace original');
      for (const requested of [
        'artifact:note.txt',
        artifact,
        path.relative(cwd, artifact),
        '../outside',
        'nested/../file.txt',
      ]) {
        expect((await put(requested)).status).toBe(403);
      }
      const read = await app.request('/file?path=artifact:note.txt');
      expect(read.status).toBe(200);
      const bytes = new Uint8Array(await read.arrayBuffer());
      expect(Buffer.from(bytes).toString()).toBe('artifact original');
      expect(read.headers.get('X-File-SHA256')).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect((await put('file.txt', 'x'.repeat(25 * 1024 * 1024 + 1))).status).toBe(413);
      expect(await fs.readFile(artifact, 'utf8')).toBe('artifact original');
      expect(await fs.readFile(path.join(cwd, 'file.txt'), 'utf8')).toBe('workspace original');
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it('returns a trusted session state view', async () => {
    const response = await createAuthorApi({
      cwd: PACKAGE_ROOT,
      sessionId: 's1',
      readState: () => ({ activation: 'active', capabilityCount: 2 }),
    }).fetch(new Request(`http://host${routes.state.path}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sessionId: 's1', activation: 'active', capabilityCount: 2 });
  });

  it('answers the feedback ledger snapshot read-only through the annotations route', async () => {
    const ledger = createAuthorFeedbackLedger(() => 7);
    const [captureId] = ledger.observe(
      ['Author document: notes.md (canvas review)', '(1) make this bold [line 1]', 'regionId: "r1"'].join('\n'),
    );
    ledger.resolve({ captureId: captureId!, resolutions: [{ regionId: 'r1', status: 'addressed', note: 'Bolded.' }] });
    const session = createAuthorSessionApi(PACKAGE_ROOT, 's1', {}, undefined, undefined, undefined, {
      readAnnotations: () => ledger.snapshot(),
    });
    const mounted = mountPackageApi(session.api, { scope: 'session', sessionId: 's1', cwd: PACKAGE_ROOT });
    try {
      const response = await mounted.fetch(`/api/plugins/${API_BASE_PATH}${routes.annotations.path}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        captures: [
          {
            captureId,
            path: 'notes.md',
            alias: 'review',
            receivedAt: 7,
            annotations: [
              {
                regionId: 'r1',
                ordinal: 1,
                comment: 'make this bold',
                status: 'addressed',
                note: 'Bolded.',
                resolvedAt: 7,
              },
            ],
          },
        ],
      });
      const write = await mounted.fetch(`/api/plugins/${API_BASE_PATH}${routes.annotations.path}`, { method: 'POST' });
      expect(write.status).toBe(404);
    } finally {
      mounted.close();
    }
  });

  it('answers an empty ledger when the session has no agent', async () => {
    const response = await createAuthorApi({ path, cwd: PACKAGE_ROOT }).fetch(
      new Request(`http://host${routes.annotations.path}`),
    );
    expect(await response.json()).toEqual({ captures: [] });
  });

  it('validates a relative document path through the open API without writing it', async () => {
    const response = await createAuthorApi({
      path,
      guardedFiles: nodeGuardedFiles,
      cwd: PACKAGE_ROOT,
      invocation,
    }).fetch(
      new Request(`http://host${routes.documentsOpen.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'README.md' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ path: 'README.md', byteLength: expect.any(Number) });
  });

  it('rejects paths that escape cwd and leaves the requested document unchanged', async () => {
    const documentPath = path.join(PACKAGE_ROOT, 'README.md');
    const before = await fs.readFile(documentPath);
    const response = await createAuthorApi({ path, guardedFiles: nodeGuardedFiles, cwd: PACKAGE_ROOT }).fetch(
      new Request(`http://host${routes.documentsOpen.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '../package.json' }),
      }),
    );

    expect(response.status).toBe(403);
    expect(await fs.readFile(documentPath)).toEqual(before);
  });
  it('serves the route through its declared package mount', async () => {
    const mounted = mountPackageApi(api, { scope: 'session', sessionId: 's1', cwd: '/repo' });
    expect((await mounted.fetch(`/api/plugins/${API_BASE_PATH}${routes.state.path}`)).status).toBe(200);
    mounted.close();
  });
  it('shares workflow read policy across file, canvas and structured routes without granting writes or sibling access', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'author-workflow-files-'));
    const cwd = path.join(home, 'workspace');
    const environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
    const root = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 'owner');
    const relative = 'workflow/workspaces/repo/running/run';
    const image = `${relative}/assets/fair-comparison.png`;
    const slides = `${relative}/slides.md`;
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 13, 10]);
    let permitted = true;
    const workflowVisible = (requested: string) => permitted && [image, slides].includes(requested);
    const session = createAuthorSessionApi(cwd, 'owner', environment, undefined, workflowVisible, nodeFileSystem, {
      path,
      invocation,
    });
    const mounted = mountPackageApi(session.api, { scope: 'session', sessionId: 'owner', cwd, environment });
    const request = (route: string, requested: string, body?: Record<string, unknown>) =>
      mounted.fetch(
        `/api/plugins/author${route}${body ? '' : `?path=${encodeURIComponent(requested)}`}`,
        body
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: requested, ...body }),
            }
          : undefined,
      );
    try {
      await fs.mkdir(cwd);
      await fs.mkdir(path.dirname(path.join(root, image)), { recursive: true });
      await fs.writeFile(path.join(root, image), bytes);
      await fs.writeFile(path.join(root, slides), '# Workflow report');
      await fs.writeFile(path.join(root, relative, 'run.json'), '{"token":"private"}');
      const sibling = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 'sibling', image);
      await fs.mkdir(path.dirname(sibling), { recursive: true });
      await fs.writeFile(sibling, 'sibling private');
      await fs.symlink(sibling, path.join(root, relative, 'link.png'));
      for (const requested of [`artifact:${image}`, path.join(root, image)]) {
        const response = await request(routes.file.path, requested);
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
        expect((await request(routes.documentsOpen.path, requested, {})).status).toBe(200);
        const save = await mounted.fetch(
          `/api/plugins/author${routes.fileWrite.path}?path=${encodeURIComponent(requested)}`,
          {
            method: 'PUT',
            headers: { 'X-Expected-SHA256': 'a'.repeat(64) },
            body: 'must not write',
          },
        );
        expect(save.status).toBe(403);
      }
      await expect(session.catalog.open(`artifact:${image}`)).resolves.toMatchObject({ byteLength: bytes.length });
      expect(
        (await request(routes.documentsOpen.path, `artifact:${slides}`, { format: 'markdown-slides' })).status,
      ).toBe(200);
      const preflight = await request(routes.documentsPreflight.path, `artifact:${slides}`, {
        format: 'markdown-slides',
      });
      expect(preflight.status).toBe(200);
      const report = (await preflight.json()) as { digest: string };
      expect(
        (
          await request(routes.documentsSerialize.path, `artifact:${slides}`, {
            format: 'markdown-slides',
            preflightDigest: report.digest,
          })
        ).status,
      ).toBe(200);
      for (const requested of [`artifact:${relative}/run.json`, `artifact:../sibling/${image}`, sibling]) {
        expect((await request(routes.file.path, requested)).status).toBeGreaterThanOrEqual(400);
        expect((await request(routes.documentsOpen.path, requested, {})).status).toBeGreaterThanOrEqual(400);
      }
      const allowEverything = createAuthorApi({
        path,
        cwd,
        sessionId: 'owner',
        environment,
        workflowVisible: () => true,
        fileSystem: nodeFileSystem,
        invocation,
      });
      expect((await allowEverything.request(`/file?path=artifact:${relative}/link.png`)).status).toBe(403);
      permitted = false;
      expect((await request(routes.file.path, `artifact:${image}`)).status).toBe(403);
      await expect(session.catalog.open(`artifact:${image}`)).rejects.toThrow('private');
      for (const route of [routes.documentsOpen.path, routes.documentsPreflight.path, routes.documentsSerialize.path]) {
        expect(
          (await request(route, `artifact:${slides}`, { format: 'markdown-slides', preflightDigest: report.digest }))
            .status,
        ).toBe(403);
      }
      const ordinary = path.join(root, 'ordinary.md');
      await fs.writeFile(ordinary, 'ordinary artifact');
      await fs.symlink(ordinary, path.join(root, 'shortcut.md'));
      await fs.link(ordinary, path.join(root, 'hardlink.md'));
      const outside = path.join(home, 'external.md');
      await fs.writeFile(outside, 'ordinary artifact');
      await fs.symlink(outside, path.join(root, 'outside.md'));
      for (const name of ['ordinary.md', 'shortcut.md', 'hardlink.md', 'outside.md']) {
        const source = `artifact:${name}`;
        const opened = await request(routes.documentsOpen.path, source, {});
        expect(opened.status).toBe(200);
        expect(await opened.json()).toMatchObject({ path: source, byteLength: 17 });
        const read = await request(routes.file.path, source);
        expect(read.status).toBe(200);
        expect(await read.text()).toBe('ordinary artifact');
      }
      const save = await mounted.fetch(`/api/plugins/author${routes.fileWrite.path}?path=artifact:outside.md`, {
        method: 'PUT',
        headers: { 'X-Expected-SHA256': 'a'.repeat(64) },
        body: 'must not write',
      });
      expect(save.status).toBe(403);
      expect(await fs.readFile(outside, 'utf8')).toBe('ordinary artifact');
      await fs.symlink(path.join(root, image), path.join(root, 'private.png'));
      expect((await request(routes.file.path, 'artifact:private.png')).status).toBe(403);
      expect((await request(routes.documentsOpen.path, 'artifact:private.png', {})).status).toBe(403);
      expect(new Uint8Array(await fs.readFile(path.join(root, image)))).toEqual(bytes);
    } finally {
      mounted.close();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
