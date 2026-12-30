import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { createNodePlatform, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  AUTHOR_PREVIEW_HTML_MAX_BYTES,
  AUTHOR_PREVIEW_TEXT_MAX_BYTES,
  createAuthorPreviewRenderer,
  renderBuiltInPreview,
} from '../../src/services/authorPreviewRender';
import type { AuthorPreviewDocumentAccess } from '../../src/services/authorPreviewRender/type';
import { readOoxmlArchive, writeOoxmlArchive } from '../../src/services/structuredDocuments/ooxmlArchive';

const FIXTURES = path.resolve(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'structured');
const signal = new AbortController().signal;

let home: string;
let access: AuthorPreviewDocumentAccess;
let artifacts: string;

async function write(root: string, relative: string, data: string | Uint8Array) {
  await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await fs.writeFile(path.join(root, relative), data);
}

const csvOf = (rows: number, columns: number) =>
  Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => `r${row}c${column}`)).join(
    '\n',
  );

async function wideXlsx(): Promise<Uint8Array> {
  const archive = await readOoxmlArchive(await fs.readFile(path.join(FIXTURES, 'simple.xlsx')));
  const letters = 'ABCDEFGHIJKL';
  const rows = Array.from(
    { length: 25 },
    (_, row) =>
      `<row r="${row + 1}">${letters
        .split('')
        .map((letter) => `<c r="${letter}${row + 1}" t="inlineStr"><is><t>${letter}${row + 1}</t></is></c>`)
        .join('')}</row>`,
  ).join('');
  const xml = `<?xml version="1.0"?><worksheet xmlns="x"><sheetData>${rows}</sheetData></worksheet>`;
  return await writeOoxmlArchive(archive, new Map([['xl/worksheets/sheet1.xml', Buffer.from(xml)]]));
}

async function longPptx(): Promise<Uint8Array> {
  const archive = await readOoxmlArchive(await fs.readFile(path.join(FIXTURES, 'simple.pptx')));
  for (let index = 2; index <= 14; index += 1) {
    const xml = `<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>Slide </a:t></a:r><a:r><a:t>${index}</a:t></a:r></a:p></p:sld>`;
    const entry = { name: `ppt/slides/slide${index}.xml`, data: Buffer.from(xml), compressionMethod: 8 };
    archive.entries.push(entry);
    archive.byName.set(entry.name, entry);
  }
  return await writeOoxmlArchive(archive, new Map());
}

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'author-preview-')));
  const cwd = path.join(home, 'workspace');
  const environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
  artifacts = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 's1');
  access = {
    path,
    guardedFiles: nodeGuardedFiles,
    fileSystem: createNodePlatform().env(cwd),
    cwd,
    sessionId: 's1',
    environment,
    workflowVisible: (relative) => relative === 'workflow/run/shown.png',
  };
  await write(cwd, 'logo.png', new Uint8Array([137, 80, 78, 71]));
  await write(cwd, 'doc.pdf', '%PDF-1.4');
  await write(cwd, 'long.txt', 'a'.repeat(AUTHOR_PREVIEW_TEXT_MAX_BYTES + 100));
  await write(cwd, 'accents.md', 'é'.repeat(AUTHOR_PREVIEW_TEXT_MAX_BYTES));
  await write(cwd, 'notes.md', '# Notes');
  await write(cwd, 'data.json', '{"a":1}');
  await write(cwd, 'flow.mmd', 'graph TD; A-->B');
  await write(cwd, 'page.html', `<p>${'x'.repeat(AUTHOR_PREVIEW_HTML_MAX_BYTES)}</p>`);
  await write(cwd, 'small.html', '<p>hi</p>');
  await write(cwd, 'big.csv', csvOf(25, 12));
  await write(cwd, 'values.csv', 'name,delta\nAda,-5\nBob,=1+1');
  await write(cwd, 'table.csv', await fs.readFile(path.join(FIXTURES, 'table.csv')));
  await write(cwd, 'simple.xlsx', await fs.readFile(path.join(FIXTURES, 'simple.xlsx')));
  await write(cwd, 'wide.xlsx', await wideXlsx());
  await write(cwd, 'simple.pptx', await fs.readFile(path.join(FIXTURES, 'simple.pptx')));
  await write(cwd, 'long.pptx', await longPptx());
  await write(cwd, 'deck.slides.md', await fs.readFile(path.join(FIXTURES, 'slides.md')));
  await write(cwd, 'long.slides.md', Array.from({ length: 15 }, (_, index) => `Intro\n\n## S${index}`).join('\n---\n'));
  await write(cwd, 'Button.stories.tsx', 'export default {};');
  await write(cwd, 'blob.bin', 'binary');
  await write(home, 'outside.txt', 'secret');
  await write(artifacts, 'clips/a.mp4', 'mp4');
  await write(artifacts, 'review.md', '# Artifact');
  await write(artifacts, 'workflow/run/hidden.png', 'png');
  await write(artifacts, 'workflow/run/shown.png', 'png');
});

afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const render = (requestPath: string, extra: { maxBytes?: number; timeSeconds?: number } = {}) =>
  renderBuiltInPreview(access, { path: requestPath, ...extra }, signal);

describe('built-in Author previews', () => {
  it('returns media as a reference with no bytes', async () => {
    await expect(render('logo.png', { timeSeconds: 4 })).resolves.toEqual({
      kind: 'image',
      src: { scope: 'workspace', path: 'logo.png' },
      mimeType: 'image/png',
    });
    await expect(render('doc.pdf')).resolves.toEqual({
      kind: 'pdf',
      src: { scope: 'workspace', path: 'doc.pdf' },
      mimeType: 'application/pdf',
    });
    for (const requested of ['artifact:clips/a.mp4', path.join(artifacts, 'clips/a.mp4')]) {
      await expect(render(requested, { timeSeconds: 3 })).resolves.toEqual({
        kind: 'video',
        src: { scope: 'artifacts', path: 'clips/a.mp4' },
        mimeType: 'video/mp4',
        timeSeconds: 3,
      });
    }
  });

  it('applies the workflow read policy to artifact media', async () => {
    await expect(render('artifact:workflow/run/hidden.png')).resolves.toMatchObject({ kind: 'unavailable' });
    await expect(render('artifact:workflow/run/shown.png')).resolves.toMatchObject({
      kind: 'image',
      src: { scope: 'artifacts', path: 'workflow/run/shown.png' },
    });
  });

  it('caps text and markdown at 4 KiB, never splitting a character', async () => {
    const long = await render('long.txt');
    expect(long).toMatchObject({ kind: 'text', language: 'txt', truncated: true });
    expect(long.kind === 'text' && long.text.length).toBe(AUTHOR_PREVIEW_TEXT_MAX_BYTES);
    const accents = await render('accents.md');
    expect(accents).toMatchObject({ kind: 'text', language: 'markdown', truncated: true });
    expect(accents.kind === 'text' && accents.text).toBe('é'.repeat(AUTHOR_PREVIEW_TEXT_MAX_BYTES / 2));
    await expect(render('notes.md')).resolves.toEqual({
      kind: 'text',
      text: '# Notes',
      language: 'markdown',
      truncated: false,
    });
    await expect(render('data.json')).resolves.toMatchObject({ language: 'json', truncated: false });
    await expect(render('flow.mmd')).resolves.toMatchObject({ language: 'mermaid' });
    await expect(render('artifact:review.md')).resolves.toMatchObject({ kind: 'text', text: '# Artifact' });
  });

  it('lets maxBytes lower the cap but never raise it', async () => {
    await expect(render('notes.md', { maxBytes: 3 })).resolves.toMatchObject({ text: '# N', truncated: true });
    const raised = await render('long.txt', { maxBytes: 1_000_000 });
    expect(raised.kind === 'text' && raised.text.length).toBe(AUTHOR_PREVIEW_TEXT_MAX_BYTES);
  });

  it('caps HTML at 64 KiB', async () => {
    const page = await render('page.html');
    expect(page).toMatchObject({ kind: 'html', truncated: true });
    expect(page.kind === 'html' && page.html.length).toBe(AUTHOR_PREVIEW_HTML_MAX_BYTES);
    await expect(render('small.html')).resolves.toEqual({ kind: 'html', html: '<p>hi</p>', truncated: false });
  });

  it('shows CSV as at most 20 rows by 10 columns, formula-looking values included', async () => {
    const big = await render('big.csv');
    expect(big).toMatchObject({ kind: 'table', truncated: true });
    if (big.kind !== 'table') throw new Error('expected a table');
    expect(big.rows).toHaveLength(20);
    expect(big.rows.every((row) => row.length === 10)).toBe(true);
    expect(big.rows[19]?.[9]).toBe('r19c9');
    await expect(render('table.csv')).resolves.toEqual({
      kind: 'table',
      rows: [
        ['name', 'note'],
        ['Ada', 'hello, world'],
      ],
      truncated: false,
    });
    await expect(render('values.csv')).resolves.toMatchObject({
      rows: [
        ['name', 'delta'],
        ['Ada', '-5'],
        ['Bob', '=1+1'],
      ],
    });
  });

  it('shows the first XLSX sheet within the same caps', async () => {
    await expect(render('simple.xlsx')).resolves.toEqual({
      kind: 'table',
      sheet: 'sheet1',
      rows: [['Ada', '2']],
      truncated: false,
    });
    const wide = await render('wide.xlsx');
    expect(wide).toMatchObject({ kind: 'table', truncated: true });
    if (wide.kind !== 'table') throw new Error('expected a table');
    expect(wide.rows).toHaveLength(20);
    expect(wide.rows[19]).toHaveLength(10);
    expect(wide.rows[19]?.[9]).toBe('J20');
  });

  it('lists at most 12 slide titles', async () => {
    await expect(render('simple.pptx')).resolves.toEqual({ kind: 'slides', titles: ['Hello'], truncated: false });
    const long = await render('long.pptx');
    expect(long).toMatchObject({ kind: 'slides', truncated: true });
    expect(long.kind === 'slides' && long.titles).toEqual([
      'Hello',
      ...Array.from({ length: 11 }, (_, i) => `Slide ${i + 2}`),
    ]);
    await expect(render('deck.slides.md')).resolves.toEqual({
      kind: 'slides',
      titles: ['One', 'Two'],
      truncated: false,
    });
    const slides = await render('long.slides.md');
    expect(slides).toMatchObject({ kind: 'slides', truncated: true });
    expect(slides.kind === 'slides' && slides.titles).toHaveLength(12);
    expect(slides.kind === 'slides' && slides.titles[0]).toBe('S0');
  });

  it('reports story previews, opaque and unreadable files as unavailable', async () => {
    for (const requested of [
      'Button.stories.tsx',
      'blob.bin',
      'missing.md',
      '../outside.txt',
      path.join(home, 'outside.txt'),
    ])
      await expect(render(requested)).resolves.toMatchObject({ kind: 'unavailable' });
    await expect(renderBuiltInPreview(undefined, { path: 'notes.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Author previews need a session.',
    });
  });
});

describe('the preview renderer', () => {
  const renderer = (warn = vi.fn()) => createAuthorPreviewRenderer({ access, typeForPath: () => 'markdown', warn });

  it('refuses malformed requests and an aborted signal', async () => {
    const previews = renderer();
    await expect(previews.render({ path: '' })).rejects.toThrow(/path/u);
    await expect(previews.render({ path: 'notes.md', maxBytes: 0 })).rejects.toThrow(/maxBytes/u);
    await expect(previews.render({ path: 'notes.md', timeSeconds: -1 })).rejects.toThrow(/timeSeconds/u);
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(previews.render({ path: 'notes.md' }, controller.signal)).rejects.toThrow('stop');
  });

  it('propagates an abort raised while a provider renders', async () => {
    const previews = renderer();
    const controller = new AbortController();
    previews.register({
      id: 'slow',
      match: () => true,
      render: async () => {
        controller.abort(new Error('cancelled'));
        throw new Error('interrupted');
      },
    });
    await expect(previews.render({ path: 'notes.md' }, controller.signal)).rejects.toThrow('cancelled');
  });

  it('treats a throwing match or an invalid result as a pass, warning once per id', async () => {
    const warn = vi.fn();
    const previews = renderer(warn);
    previews.register({
      id: 'broken',
      match: () => {
        throw new Error('boom');
      },
      render: async () => ({ kind: 'unavailable', reason: 'never' }),
    });
    previews.register({ id: 'odd', match: () => true, render: async () => 42 as never });
    await expect(previews.render({ path: 'notes.md' })).resolves.toMatchObject({ kind: 'text' });
    await expect(previews.render({ path: 'notes.md' })).resolves.toMatchObject({ kind: 'text' });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('refuses a provider without match and render functions', () => {
    expect(() => renderer().register({ id: 'half', match: () => true } as never)).toThrow(/match and render/u);
  });
});

describe('read-only temporary previews (Node confinement and distinct error reasons)', () => {
  it('reads temporary text and media inside PO_SESSION_TEMP_DIR and rejects symlinks, traversal, directories, and missing host capability', async () => {
    const tempRoot = path.join(home, 'temp', 's1');
    const siblingTemp = path.join(home, 'temp', 's2');
    await write(access.cwd, 'same.md', 'FROM WORKSPACE');
    await write(artifacts, 'same.md', 'FROM ARTIFACT');
    await write(tempRoot, 'same.md', 'FROM TEMPORARY');
    await write(tempRoot, 'notes.md', '# Scratch notes');
    await write(tempRoot, 'shots/a.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await fs.mkdir(path.join(tempRoot, 'folder'), { recursive: true });
    await write(siblingTemp, 'secret.md', 'from another session');
    await fs.symlink(path.join(siblingTemp, 'secret.md'), path.join(tempRoot, 'escape.md'));
    await fs.symlink(path.join(siblingTemp, 'secret.md'), path.join(tempRoot, 'escape.png'));

    const tempAccess: AuthorPreviewDocumentAccess = {
      ...access,
      environment: { ...access.environment, [PO_SESSION_TEMP_DIR]: tempRoot },
    };
    await expect(renderBuiltInPreview(tempAccess, { path: 'same.md' }, signal)).resolves.toMatchObject({
      kind: 'text',
      text: 'FROM WORKSPACE',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'artifact:same.md' }, signal)).resolves.toMatchObject({
      kind: 'text',
      text: 'FROM ARTIFACT',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:same.md' }, signal)).resolves.toMatchObject({
      kind: 'text',
      text: 'FROM TEMPORARY',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:notes.md' }, signal)).resolves.toMatchObject({
      kind: 'text',
      text: '# Scratch notes',
      language: 'markdown',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:shots/a.png' }, signal)).resolves.toEqual({
      kind: 'image',
      src: { scope: 'temporary', path: 'shots/a.png' },
      mimeType: 'image/png',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:missing.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Temporary file is no longer available.',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:escape.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Temporary file cannot be read.',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:escape.png' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Temporary file cannot be read.',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:folder' }, signal)).resolves.toMatchObject({
      kind: 'unavailable',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:../s2/secret.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Invalid temporary file path.',
    });
    await expect(renderBuiltInPreview(tempAccess, { path: 'temporary:artifact:notes.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Invalid temporary file path.',
    });
    // Missing host temp capability returns distinct host-capability copy, never "trimmed" copy.
    await expect(renderBuiltInPreview(access, { path: 'temporary:notes.md' }, signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Temporary files are not available on this host.',
    });
  });
});
