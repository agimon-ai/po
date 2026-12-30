import { mkdir, readdir, readFile, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AuthorPreviewRequest, AuthorRenderedPreview, PoAuthorService } from '@agimon-ai/po-author';
import {
  PO_SESSION_TEMP_DIR,
  type PoElectronService,
  type PoPageCaptureRequest,
  type PoPageCaptureService,
} from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCanvasApi } from '../../src/extensions/workspaces/sessions/(backend)/api/infinite-canvas/_lib/canvasApi';
import { serializeCanvasDocument } from '../../src/schemas/canvasDocument';
import { electronPageCapture } from '../../src/services/canvasExport';
import { boardFileStem, createCanvasService, nodePreviewPlan } from '../../src/services/canvasService';
import type { PoInfiniteCanvasService } from '../../src/services/canvasService/type';
import { board, canvasFixture, statusOf } from '../helpers/canvasFixture';

type Fixture = Awaited<ReturnType<typeof canvasFixture>>;
let fixture: Fixture;
beforeEach(async () => {
  fixture = await canvasFixture();
});
afterEach(async () => {
  await fixture.dispose();
});

const previewBoard = {
  version: 1,
  nodes: [
    { id: 'note', type: 'note', position: { x: 0, y: 0 }, text: 'Remember' },
    { id: 'file', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/a.md' } },
    { id: 'frame', type: 'frame', position: { x: 0, y: 0 }, ref: { path: 'artifact:v.mp4', timeSeconds: 2.5 } },
    { id: 'story', type: 'story', position: { x: 0, y: 0 }, ref: { projectPath: 'app', storyPath: 'A.stories.tsx' } },
    {
      id: 'shot',
      type: 'story',
      position: { x: 0, y: 0 },
      ref: { projectPath: 'app', storyPath: 'A.stories.tsx', capture: 'artifact:shots/a.png' },
    },
    { id: 'space', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: '@space:team/a.md' } },
    { id: 'broken', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/broken.md' } },
    { id: 'slow', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/slow.md' } },
    { id: 'plugin', type: 'sheet-cell', position: { x: 0, y: 0 } },
  ],
  edges: [],
};

function fakeAuthor() {
  const requests: AuthorPreviewRequest[] = [];
  const author = {
    renderPreview: vi.fn(
      async (request: AuthorPreviewRequest, signal?: AbortSignal): Promise<AuthorRenderedPreview> => {
        requests.push(request);
        if (request.path === 'docs/broken.md') throw new Error('boom');
        if (request.path === 'docs/slow.md')
          await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
        return { kind: 'text', text: request.path, truncated: false };
      },
    ),
  } as unknown as PoAuthorService;
  return { author, requests };
}

describe('po/infinite-canvas', () => {
  let service: PoInfiniteCanvasService;
  let author: PoAuthorService | undefined;
  beforeEach(() => {
    author = undefined;
    service = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => author,
      previewTimeoutMs: 50,
    });
  });

  it('serves GET /boards with workspace boards only and honors workspace ignores', async () => {
    const temp = path.join(fixture.base, 'scratch');
    await mkdir(temp);
    const scoped = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: { ...fixture.files, environment: { ...fixture.files.environment, [PO_SESSION_TEMP_DIR]: temp } },
      author: () => undefined,
    });
    await writeFile(path.join(fixture.workspace, '.gitignore'), 'ignored/\n');
    await writeFile(path.join(fixture.workspace, 'plain.json'), '{}');
    await mkdir(path.join(fixture.workspace, 'not-a-file.canvas.json'));
    await scoped.create('boards/visible.canvas.json', board());
    await mkdir(path.join(fixture.workspace, 'ignored'));
    await mkdir(fixture.artifacts, { recursive: true });
    for (const folder of [path.join(fixture.workspace, 'ignored'), fixture.artifacts, temp]) {
      await writeFile(path.join(folder, 'hidden.canvas.json'), serializeCanvasDocument(board()));
    }
    const api = createCanvasApi(scoped);
    const result = await api.request('/boards');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ boards: ['boards/visible.canvas.json'] });

    await Promise.all(
      Array.from({ length: 1001 }, (_, index) => writeFile(path.join(fixture.workspace, `${index}.canvas.json`), '{}')),
    );
    const payload = (await (await api.request('/boards')).json()) as { boards: string[] };
    expect(payload.boards).toHaveLength(1000);
  });
  it('reads, creates and writes boards and announces every save', async () => {
    const changes: unknown[] = [];
    const failure = new Error('a broken subscriber');
    service.subscribe(() => {
      throw failure;
    });
    const stop = service.subscribe((change) => changes.push(change));
    const created = await service.create('boards/a.canvas.json', board());
    const read = await service.read('boards/a.canvas.json');
    expect(read).toMatchObject({ path: 'boards/a.canvas.json', sha256: created.sha256, writable: true });
    const written = await service.write('boards/a.canvas.json', board('B'), read.sha256);
    expect(await statusOf(service.write('boards/a.canvas.json', board('C'), read.sha256))).toBe(409);
    expect(await statusOf(service.create('boards/a.canvas.json', board()))).toBe(409);
    expect(changes).toEqual([
      { path: 'boards/a.canvas.json', sha256: created.sha256 },
      { path: 'boards/a.canvas.json', sha256: written.sha256 },
    ]);
    expect(fixture.logger.warn).toHaveBeenCalledWith('Canvas change subscriber failed.', failure);
    stop();
    await service.write('boards/a.canvas.json', board('D'), written.sha256);
    expect(changes).toHaveLength(2);
  });

  it.each(['', 'artifact:'])(
    'publishes exactly one concurrent %scopy without clobbering the winner',
    async (prefix) => {
      const api = createCanvasApi(service);
      const copyPath = `${prefix}boards/a-copy.canvas.json`;
      const documents = [board('First draft'), board('Second draft')];
      const create = async (path: string, document: ReturnType<typeof board>) =>
        api.request('/document/create', {
          method: 'POST',
          body: JSON.stringify({ path, document }),
        });
      const results = await Promise.all(documents.map((document) => create(copyPath, document)));
      expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([200, 409]);
      const winner = results.findIndex((result) => result.ok);
      const file = path.join(prefix ? fixture.artifacts : fixture.workspace, 'boards/a-copy.canvas.json');
      expect(await readFile(file, 'utf8')).toBe(serializeCanvasDocument(documents[winner]!));
      const suffix = `${prefix}boards/a-copy-2.canvas.json`;
      expect((await create(suffix, documents[1 - winner]!)).status).toBe(200);
      expect((await service.read(suffix)).document).toEqual(documents[1 - winner]);
      expect(await readFile(file, 'utf8')).toBe(serializeCanvasDocument(documents[winner]!));
    },
  );

  it('makes new boards under a free name in the configured folder, artifact:canvas by default', async () => {
    const first = await service.newBoard();
    const second = await service.newBoard('  ');
    expect([first.path, second.path]).toEqual([
      'artifact:canvas/untitled-board.canvas.json',
      'artifact:canvas/untitled-board-2.canvas.json',
    ]);
    expect((await service.read(first.path)).document).toEqual({
      version: 1,
      title: 'Untitled board',
      nodes: [],
      edges: [],
    });
    const configured = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      directory: () => 'docs/canvas/',
    });
    expect((await configured.newBoard('Checkout flow!')).path).toBe('docs/canvas/checkout-flow.canvas.json');
    expect(boardFileStem('--Ünïcode / Plan--')).toBe('n-code-plan');
    expect(boardFileStem('!!!')).toBe('untitled-board');
  });
  it('isolates each node preview and maps every node type', async () => {
    const fake = fakeAuthor();
    author = fake.author;
    await service.create('p.canvas.json', previewBoard);
    const ids = [...previewBoard.nodes.map((node) => node.id), 'missing', 'note'];
    const previews = await service.previews('p.canvas.json', ids);
    expect(previews.note).toEqual({ kind: 'text', text: 'Remember', truncated: false });
    expect(previews.file).toEqual({ kind: 'text', text: 'docs/a.md', truncated: false });
    expect(previews.shot).toEqual({ kind: 'text', text: 'artifact:shots/a.png', truncated: false });
    expect(previews.story).toEqual({
      kind: 'unavailable',
      reason: 'Set ref.capture to a rendered image, such as the artifacts[].path design.componentVisual returns.',
    });
    expect(previews.space).toMatchObject({ kind: 'unavailable' });
    expect(previews.broken).toEqual({ kind: 'unavailable', reason: 'The preview could not be rendered.' });
    expect(previews.slow).toEqual({ kind: 'unavailable', reason: 'The preview took too long.' });
    expect(previews.plugin).toMatchObject({ kind: 'unavailable' });
    expect(previews.missing).toEqual({ kind: 'unavailable', reason: 'No node has this id.' });
    expect(fake.requests).toContainEqual({ path: 'artifact:v.mp4', timeSeconds: 2.5 });
    expect(Object.keys(previews)).toHaveLength(ids.length - 1);
  });

  it('fills a free slot before slower previews finish and preserves request order', async () => {
    const nodes = Array.from({ length: 9 }, (_, x) => ({
      id: 'node' + x,
      type: 'artifact',
      position: { x, y: 0 },
      ref: { path: x + '.md' },
    }));
    const ids = nodes.map(({ id }) => id);
    await service.create('p.canvas.json', { version: 1, nodes, edges: [] });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    author = fakeAuthor().author;
    vi.spyOn(author, 'renderPreview').mockImplementation(async ({ path }) => {
      peak = Math.max(peak, ++active);
      if (path === '8.md') release();
      else if (path !== '7.md') await blocked;
      else await Promise.resolve();
      active--;
      return { kind: 'text', text: path, truncated: false };
    });
    const result = await service.previews('p.canvas.json', ids);
    expect(peak).toBe(8);
    expect(Object.keys(result)).toEqual(ids);
    expect(Object.values(result)).toEqual(nodes.map(({ ref }) => ({ kind: 'text', text: ref.path, truncated: false })));
  });

  it('answers unavailable without po/author and caps a call at 50 ids', async () => {
    await service.create('p.canvas.json', previewBoard);
    expect((await service.previews('p.canvas.json', ['file'])).file).toEqual({
      kind: 'unavailable',
      reason: 'Previews need po/author.',
    });
    const many = Array.from({ length: 51 }, (_, index) => `n${index}`);
    expect(await statusOf(service.previews('p.canvas.json', many))).toBe(400);
    expect(Object.keys(await service.previews('p.canvas.json', many.slice(0, 50)))).toHaveLength(50);
  });

  it('preserves Error abort reasons and wraps other reasons as causes', async () => {
    const stop = new Error('stop');
    author = fakeAuthor().author;
    await service.create('p.canvas.json', previewBoard);
    await expect(service.previews('p.canvas.json', ['slow'], AbortSignal.abort(stop))).rejects.toBe(stop);

    const controller = new AbortController();
    vi.spyOn(author, 'renderPreview').mockImplementationOnce(async () => {
      controller.abort('cancelled');
      return { kind: 'unavailable', reason: 'cancelled' };
    });
    await expect(service.previews('p.canvas.json', ['slow'], controller.signal)).rejects.toMatchObject({
      message: 'Canvas preview was aborted.',
      cause: 'cancelled',
    });
  });

  it('interrupts active renders and leaves queued previews unstarted on cancellation', async () => {
    const nodes = Array.from({ length: 9 }, (_, x) => ({
      id: 'node' + x,
      type: 'artifact',
      position: { x, y: 0 },
      ref: { path: x + '.md' },
    }));
    await service.create('p.canvas.json', { version: 1, nodes, edges: [] });
    const controller = new AbortController();
    const stop = new Error('cancel previews');
    const signals: AbortSignal[] = [];
    author = fakeAuthor().author;
    vi.spyOn(author, 'renderPreview').mockImplementation(
      (_request, signal) =>
        new Promise((_, reject) => {
          signals.push(signal!);
          signal!.addEventListener('abort', () => reject(stop), { once: true });
          if (signals.length === 8) controller.abort(stop);
        }),
    );
    await expect(
      service.previews(
        'p.canvas.json',
        nodes.map(({ id }) => id),
        controller.signal,
      ),
    ).rejects.toBe(stop);
    expect(signals).toHaveLength(8);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('plans frame times and plain files', () => {
    expect(nodePreviewPlan({ id: 'f', type: 'frame', position: { x: 0, y: 0 }, ref: { path: 'v.mp4' } })).toEqual({
      path: 'v.mp4',
    });
    expect(
      nodePreviewPlan({ id: 's', type: 'story', position: { x: 0, y: 0 }, ref: { capture: '@space:t/a.png' } }),
    ).toMatchObject({ kind: 'unavailable' });
  });

  it('exports a board to PNG through the page capturer and saves it once unless told to overwrite', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await mkdir(path.join(fixture.artifacts, 'shots'), { recursive: true });
    await writeFile(path.join(fixture.artifacts, 'shots/a.png'), png);
    await service.create('p.canvas.json', previewBoard);
    const request = { path: 'p.canvas.json', nodeIds: ['note', 'shot'], padding: 0 };
    expect(await statusOf(service.exportImage(request))).toBe(503);

    const pages: PoPageCaptureRequest[] = [];
    let answer = png.toString('base64');
    const capture: PoPageCaptureService = {
      abiVersion: 1,
      captureHtml: async (page) => {
        pages.push(page);
        return { png: answer };
      },
    };
    const exporting = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => capture,
    });
    const result = await exporting.exportImage({ ...request, outputPath: 'artifact:exports/a.png' });
    expect(result).toMatchObject({ width: 280, height: 200, scale: 1, nodes: 2, savedPath: 'artifact:exports/a.png' });
    expect(pages[0]).toMatchObject({ width: 280, height: 200, darkMode: false });
    expect(pages[0]?.html).toContain(`data:image/png;base64,${png.toString('base64')}`);
    expect(await readFile(path.join(fixture.artifacts, 'exports/a.png'))).toEqual(png);
    expect(await statusOf(exporting.exportImage({ ...request, outputPath: 'artifact:exports/a.png' }))).toBe(409);
    await exporting.exportImage({ ...request, outputPath: 'artifact:exports/a.png', overwrite: true });
    expect(await statusOf(exporting.exportImage({ ...request, outputPath: 'exports/a.png' }))).toBe(400);
    expect(await statusOf(exporting.exportImage({ ...request, scale: 3 }))).toBe(400);
    answer = Buffer.from('not a png').toString('base64');
    expect(await statusOf(exporting.exportImage(request))).toBe(503);
  });

  it('exports saved HTML captures without loading the source and reports each missing or invalid capture', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=';
    await mkdir(fixture.artifacts, { recursive: true });
    await writeFile(path.join(fixture.artifacts, 'capture.png'), Buffer.from(png, 'base64'));
    const source = '<script>neverRenderSource()</script>';
    await writeFile(path.join(fixture.workspace, 'page.HTML'), source);
    await writeFile(path.join(fixture.workspace, 'fake.png'), source);
    const boardPath = 'captures.canvas.json';
    const refs = [
      { path: 'page.HTML' },
      { path: 'page.HTML', capture: 'fake.png' },
      { path: 'page.HTML', capture: 'page.HTML' },
      { path: 'page.HTML', capture: 'missing.png' },
      { path: 'page.HTML', capture: '@space:team/page.png' },
      { path: 'page.HTML', capture: 'artifact:capture.png' },
      // HTML captures and ordinary images share the same 50-image budget.
      ...Array.from({ length: 49 }, () => ({ path: 'artifact:capture.png' })),
      { path: 'page.HTML', capture: 'artifact:capture.png' },
      { path: 'page.HTML' },
    ];
    await service.create(boardPath, {
      version: 1,
      nodes: refs.map((ref, index) => ({
        id: `n${index}`,
        type: 'artifact',
        position: { x: (index % 10) * 300, y: Math.floor(index / 10) * 220 },
        ref,
      })),
      edges: [],
    });
    const exporting = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => ({
        abiVersion: 1,
        captureHtml: async ({ html }) => {
          expect(html).toContain("default-src 'none'");
          expect(html).not.toContain('neverRenderSource');
          expect(html).not.toContain('<iframe');
          expect(html).toContain('object-fit: contain');
          expect(html).toContain('Saved HTML capture: page.HTML');
          expect(html.match(/HTML capture unavailable/gu)).toHaveLength(7);
          expect(html.match(/data:image\/png;base64,/gu)).toHaveLength(50);
          return { png };
        },
      }),
    });
    const result = await exporting.exportImage({ path: boardPath });
    expect(result.warnings).toEqual([
      expect.stringMatching(/^n0: HTML capture missing/u),
      expect.stringMatching(/^n1: HTML capture skipped/u),
      expect.stringMatching(/^n2: HTML capture missing/u),
      expect.stringMatching(/^n3: HTML capture unavailable/u),
      expect.stringMatching(/^n4: HTML capture unavailable/u),
      'Only the first 50 images are drawn.',
      expect.stringMatching(/^n55: HTML capture skipped/u),
      expect.stringMatching(/^n56: HTML capture missing/u),
    ]);
  });

  it('validates export options and reports card images it cannot draw', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    await mkdir(path.join(fixture.workspace, 'img'), { recursive: true });
    await writeFile(path.join(fixture.workspace, 'img/a.jpg'), jpeg);
    await writeFile(path.join(fixture.workspace, 'img/fake.png'), 'not an image');
    const at = (x: number) => ({ x, y: 0 });
    await service.create('i.canvas.json', {
      version: 1,
      nodes: [
        { id: 'jpg', type: 'artifact', position: at(0), ref: { path: 'img/a.jpg' } },
        { id: 'fake', type: 'artifact', position: at(300), ref: { path: 'img/fake.png' } },
        { id: 'gone', type: 'artifact', position: at(600), ref: { path: 'img/gone.png' } },
        { id: 'space', type: 'artifact', position: at(900), ref: { path: '@space:team/a.png' } },
      ],
      edges: [],
    });
    const pages: PoPageCaptureRequest[] = [];
    let fail: Error | string | undefined;
    const capture: PoPageCaptureService = {
      abiVersion: 1,
      captureHtml: async (page) => {
        if (fail !== undefined) return Promise.reject(fail);
        pages.push(page);
        return { png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64') };
      },
    };
    const exporting = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => capture,
    });
    const request = { path: 'i.canvas.json' };
    expect(await statusOf(exporting.exportImage({ ...request, padding: -1 }))).toBe(400);
    expect(await statusOf(exporting.exportImage({ ...request, theme: 'nope' }))).toBe(400);

    const result = await exporting.exportImage({ ...request, theme: 'po-nord-dark' });
    expect(pages[0]).toMatchObject({ darkMode: true });
    expect(pages[0]?.html).toContain(`data:image/jpeg;base64,${jpeg.toString('base64')}`);
    expect(pages[0]?.html).toContain('Space images are not exported yet.');
    expect(result.warnings).toEqual([
      expect.stringMatching(/^fake: image skipped/u),
      expect.stringMatching(/^gone: image unavailable/u),
    ]);

    fail = new Error('renderer crashed');
    await expect(exporting.exportImage(request)).rejects.toBe(fail);
    fail = 'renderer disconnected';
    await expect(exporting.exportImage(request)).rejects.toMatchObject({ message: fail, cause: fail });

    // No theme named: the person's scheme picks the shipped theme; a named theme still wins.
    fail = undefined;
    let scheme: 'light' | 'dark' | undefined = 'dark';
    const themed = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => capture,
      colorScheme: () => scheme,
    });
    await themed.exportImage(request);
    expect(pages.at(-1)).toMatchObject({ darkMode: true });
    await themed.exportImage({ ...request, theme: 'po-one-light' });
    expect(pages.at(-1)).toMatchObject({ darkMode: false });
    scheme = undefined;
    await themed.exportImage(request);
    expect(pages.at(-1)).toMatchObject({ darkMode: false });
  });

  it('distinguishes a caller cancellation from a renderer timeout', async () => {
    await service.create('p.canvas.json', previewBoard);
    const caller = new AbortController();
    const timeout = new AbortController();
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    let abort = () => caller.abort('cancelled');
    const exporting = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => ({
        abiVersion: 1,
        captureHtml: async () => {
          abort();
          return { png: '' };
        },
      }),
    });
    try {
      const request = { path: 'p.canvas.json', nodeIds: ['note'] };
      await expect(exporting.exportImage(request, caller.signal)).rejects.toMatchObject({ cause: 'cancelled' });
      abort = () => timeout.abort();
      await expect(exporting.exportImage(request)).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('too long'),
      });
    } finally {
      timer.mockRestore();
    }
  });
  it('captures through Electron from a temporary page file it always removes', async () => {
    const seen: { url: string; html: string }[] = [];
    const electron = {
      capturePage: vi.fn(async (request: { url: string }) => {
        seen.push({ url: request.url, html: await readFile(new URL(request.url), 'utf8') });
        if (seen.length > 1) throw new Error('window closed');
        return { png: 'cG5n' };
      }),
    } as unknown as PoElectronService;
    const capture = electronPageCapture(electron, fixture.files, `${fixture.base}/tmp/`);
    const page = { html: '<p>board</p>', width: 10, height: 20, darkMode: false };
    await expect(capture.captureHtml(page)).resolves.toEqual({ png: 'cG5n' });
    await expect(capture.captureHtml(page)).rejects.toThrow('window closed');
    expect(seen.map((entry) => entry.html)).toEqual(['<p>board</p>', '<p>board</p>']);
    expect(seen[0]?.url).toMatch(/^file:\/\/.*\/tmp\/canvas-export\/[^/]+\.html$/u);
    expect(await readdir(path.join(fixture.base, 'tmp/canvas-export'))).toEqual([]);
  });

  it('isolates 3x3 board-scope x card-scope reads with identical filenames and reads temporary images in bounded exports', async () => {
    const tempDir = path.join(fixture.base, 'session-temp');
    await mkdir(tempDir, { recursive: true });
    await mkdir(fixture.artifacts, { recursive: true });
    await writeFile(path.join(fixture.workspace, 'same.md'), 'FROM WORKSPACE');
    await writeFile(path.join(fixture.artifacts, 'same.md'), 'FROM ARTIFACT');
    await writeFile(path.join(tempDir, 'same.md'), 'FROM TEMPORARY');
    const tempPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
    await writeFile(path.join(tempDir, 'shot.png'), tempPng);

    const files = {
      ...fixture.files,
      environment: { ...fixture.files.environment, [PO_SESSION_TEMP_DIR]: tempDir },
    };
    const scopedAuthor = {
      renderPreview: vi.fn(async (request: AuthorPreviewRequest): Promise<AuthorRenderedPreview> => {
        if (request.path === 'same.md')
          return {
            kind: 'text',
            text: await readFile(path.join(fixture.workspace, 'same.md'), 'utf8'),
            truncated: false,
          };
        if (request.path === 'artifact:same.md')
          return {
            kind: 'text',
            text: await readFile(path.join(fixture.artifacts, 'same.md'), 'utf8'),
            truncated: false,
          };
        if (request.path === 'temporary:same.md')
          return { kind: 'text', text: await readFile(path.join(tempDir, 'same.md'), 'utf8'), truncated: false };
        if (request.path === 'temporary:shot.png')
          return { kind: 'image', src: { scope: 'temporary', path: 'shot.png' }, mimeType: 'image/png' };
        return { kind: 'unavailable', reason: `unexpected ${request.path}` };
      }),
    } as unknown as PoAuthorService;
    const pages: PoPageCaptureRequest[] = [];
    const capture: PoPageCaptureService = {
      abiVersion: 1,
      captureHtml: async (page) => {
        pages.push(page);
        return { png: tempPng.toString('base64') };
      },
    };
    const svc = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files,
      author: () => scopedAuthor,
      capture: () => capture,
    });

    const threeScopeDoc = {
      version: 1 as const,
      nodes: [
        { id: 'ws', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'same.md' } },
        { id: 'art', type: 'artifact', position: { x: 300, y: 0 }, ref: { path: 'artifact:same.md' } },
        { id: 'tmp', type: 'artifact', position: { x: 600, y: 0 }, ref: { path: 'temporary:same.md' } },
        { id: 'tmpImg', type: 'artifact', position: { x: 900, y: 0 }, ref: { path: 'temporary:shot.png' } },
      ],
      edges: [],
    };
    for (const boardPath of [
      'ws-board.canvas.json',
      'artifact:art-board.canvas.json',
      'temporary:tmp-board.canvas.json',
    ]) {
      await svc.create(boardPath, threeScopeDoc);
      const previews = await svc.previews(boardPath, ['ws', 'art', 'tmp', 'tmpImg']);
      expect(previews.ws).toMatchObject({ kind: 'text', text: 'FROM WORKSPACE' });
      expect(previews.art).toMatchObject({ kind: 'text', text: 'FROM ARTIFACT' });
      expect(previews.tmp).toMatchObject({ kind: 'text', text: 'FROM TEMPORARY' });
      expect(previews.tmpImg).toEqual({
        kind: 'image',
        src: { scope: 'temporary', path: 'shot.png' },
        mimeType: 'image/png',
      });
    }

    // Export inlines temporary raster image and skips oversized workspace image BEFORE reading full bytes.
    const hugePath = path.join(fixture.workspace, 'huge.png');
    await writeFile(hugePath, tempPng);
    await truncate(hugePath, 12 * 1024 * 1024);
    const openSpy = vi.spyOn(files.fileSystem, 'openBinaryReader');
    await svc.create('export-bounded.canvas.json', {
      version: 1,
      nodes: [
        { id: 'tmpImg', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'temporary:shot.png' } },
        { id: 'huge', type: 'artifact', position: { x: 300, y: 0 }, ref: { path: 'huge.png' } },
      ],
      edges: [],
    });
    const exported = await svc.exportImage({ path: 'export-bounded.canvas.json' });
    expect(pages.at(-1)?.html).toContain(`data:image/png;base64,${tempPng.toString('base64')}`);
    expect(exported.warnings).toEqual([expect.stringMatching(/^huge: image skipped/u)]);
    expect(openSpy.mock.calls.some(([location]) => String(location).endsWith('huge.png'))).toBe(false);
    openSpy.mockRestore();
  });
});
