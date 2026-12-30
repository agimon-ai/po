import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { createAuthorApi } from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorApi';
import {
  AUTHOR_DOCUMENT_MAX_BYTES,
  createAuthorDocumentApi,
} from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorDocumentApi';
import { parseCsv, preflightCsv, serializeCsv } from '../../src/services/structuredDocuments/csv';
import { AUTHOR_VIDEO_MAX_BYTES } from '../../src/services/structuredDocuments/document';
import {
  parseMarkdownSlides,
  preflightMarkdownSlides,
  serializeMarkdownSlides,
} from '../../src/services/structuredDocuments/markdownSlides';
import { readOoxmlArchive, writeOoxmlArchive } from '../../src/services/structuredDocuments/ooxmlArchive';
import { parsePptx, preflightPptx, serializePptx } from '../../src/services/structuredDocuments/pptx';
import { parseXlsx, preflightXlsx, serializeXlsx } from '../../src/services/structuredDocuments/xlsx';
import { routes } from '../../src/types/apiRoutes';

const PACKAGE_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const FIXTURES = path.join(PACKAGE_ROOT, 'tests/fixtures/structured');

async function fixture(name: string): Promise<Buffer> {
  return await fs.readFile(path.join(FIXTURES, name));
}

describe('structured document adapters', () => {
  it('round-trips bounded Markdown slides through accepted preflight', () => {
    const source = '# One\n\n---\n\n# Two\n';
    const document = parseMarkdownSlides(source);
    expect(document.fragments.map((fragment) => fragment.text)).toEqual(['# One', '# Two']);
    const operations = [{ fragmentId: 'slide:2', replacement: '# Changed' }];
    const report = preflightMarkdownSlides(source, operations);
    const result = serializeMarkdownSlides(source, operations, report.digest);
    expect(Buffer.from(result.bytes).toString()).toContain('# Changed');
    expect(result.operationLog[0]?.previous).toBe('# Two');
  });

  it('preserves a CSV dialect and rejects formula triggers', () => {
    const source = 'name;note\r\nAda;hello';
    const withBom = new TextEncoder().encode(`\uFEFF${source}`);
    expect(parseCsv(withBom).manifest.sourceDigest).toBe(createHash('sha256').update(withBom).digest('hex'));
    expect(parseCsv(source).manifest.metadata.delimiter).toBe(';');
    const rejected = preflightCsv(source, [{ fragmentId: 'cell:2:2', replacement: '  =cmd()' }]);
    expect(rejected.accepted).toBe(false);
    const operations = [{ fragmentId: 'cell:2:2', replacement: 'hello; world' }];
    const report = preflightCsv(source, operations);
    expect(Buffer.from(serializeCsv(source, operations, report.digest).bytes).toString()).toBe(
      'name;note\r\nAda;"hello; world"',
    );
  });

  it('keeps a trailing CSV record delimiter', () => {
    const source = 'name,note\r\nAda,"hello, world"\r\n';
    const operations = [{ fragmentId: 'cell:2:1', replacement: 'Grace' }];
    const report = preflightCsv(source, operations);
    expect(Buffer.from(serializeCsv(source, operations, report.digest).bytes).toString()).toBe(
      'name,note\r\nGrace,"hello, world"\r\n',
    );
  });

  it('binds CSV preflight to the normalized dialect and rejects invalid dialects', () => {
    const source = 'name,note\nAda,hello';
    const operations = [{ fragmentId: 'cell:2:2', replacement: 'updated' }];
    const lfReport = preflightCsv(source, operations, { recordDelimiter: '\n' });

    expect(() => serializeCsv(source, operations, lfReport.digest, { recordDelimiter: '\r\n' })).toThrow(
      'current preflight',
    );
    expect(
      Buffer.from(serializeCsv(source, operations, lfReport.digest, { recordDelimiter: '\n' }).bytes).toString(),
    ).toBe('name,note\nAda,updated');
    expect(() => parseCsv(source, { delimiter: ':' as ',' })).toThrow('Invalid CSV delimiter');
    expect(() => parseCsv(source, { recordDelimiter: '\r' as '\n' })).toThrow('Invalid CSV record delimiter');
  });
  it('replaces one PPTX text run and preserves untouched entry payloads', async () => {
    const source = await fixture('simple.pptx');
    const document = await parsePptx(source);
    expect(document.manifest.sourceDigest).toBe(createHash('sha256').update(source).digest('hex'));
    expect(document.fragments).toMatchObject([{ text: 'Hello', kind: 'text-run' }]);
    const operations = [{ fragmentId: document.fragments[0]!.id, replacement: 'Goodbye' }];
    const report = await preflightPptx(source, operations);
    const output = await serializePptx(source, operations, report.digest);
    expect((await parsePptx(output.bytes)).fragments[0]?.text).toBe('Goodbye');
    expect(new TextDecoder().decode((await readOoxmlArchive(output.bytes)).byName.get('marker.txt')?.data)).toBe(
      'untouched',
    );
  });

  it('replaces an XLSX literal cell and leaves formula cells read-only', async () => {
    const source = await fixture('simple.xlsx');
    const document = await parseXlsx(source);
    expect(document.fragments.map(({ text, readOnly }) => ({ text, readOnly }))).toEqual([
      { text: 'Ada', readOnly: false },
      { text: '2', readOnly: true },
    ]);
    const denied = await preflightXlsx(source, [{ fragmentId: document.fragments[1]!.id, replacement: '3' }]);
    expect(denied.accepted).toBe(false);
    const operations = [{ fragmentId: document.fragments[0]!.id, replacement: 'Grace' }];
    const report = await preflightXlsx(source, operations);
    const output = await serializeXlsx(source, operations, report.digest);
    expect((await parseXlsx(output.bytes)).fragments[0]?.text).toBe('Grace');
  });

  it('preserves stored binary parts, directories and deflated UTF-8 content in plain byte views', async () => {
    const archive = await readOoxmlArchive(await fixture('simple.xlsx'));
    const binary = Uint8Array.of(0, 255, 128);
    archive.entries.push(
      { name: 'media/', data: new Uint8Array(), compressionMethod: 0 },
      { name: 'media/é.png', data: binary, compressionMethod: 0 },
      { name: 'notes.txt', data: new Uint8Array(), compressionMethod: 8 },
    );
    const output = await writeOoxmlArchive(archive, new Map([['notes.txt', '東京']]));
    const view = new Uint8Array(output.length + 2);
    view.set(output, 1);
    const { byName } = await readOoxmlArchive(view.subarray(1, -1));
    expect(byName.get('media/')?.data).toHaveLength(0);
    expect(byName.get('media/é.png')).toMatchObject({ compressionMethod: 0, data: binary });
    expect(byName.get('notes.txt')).toMatchObject({ compressionMethod: 8, data: new TextEncoder().encode('東京') });
  });

  it('opens protected XLSX sheets read-only without preventing edits on other sheets', async () => {
    const archive = await readOoxmlArchive(await fixture('simple.xlsx'));
    const firstSheet = 'xl/worksheets/sheet1.xml';
    const worksheet = archive.byName.get(firstSheet)!;
    const protectedXml = new TextDecoder()
      .decode(worksheet.data)
      .replace(
        '</worksheet>',
        '<s:sheetProtection xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main" sheet="1"/></worksheet>',
      );
    archive.entries.push({ ...worksheet, name: 'xl/worksheets/sheet2.xml' });
    const source = await writeOoxmlArchive(archive, new Map([[firstSheet, Buffer.from(protectedXml)]]));
    const { fragments } = await parseXlsx(source);
    const [locked, , editable] = fragments;
    expect(locked).toMatchObject({ text: 'Ada', readOnly: true });
    expect(editable).toMatchObject({ text: 'Ada', readOnly: false });
    await expect(preflightXlsx(source, [{ fragmentId: locked!.id, replacement: 'Grace' }])).resolves.toMatchObject({
      accepted: false,
      issues: [{ code: 'read-only', fragmentId: locked!.id }],
    });
    const operations = [{ fragmentId: editable!.id, replacement: 'Grace' }];
    const report = await preflightXlsx(source, operations);
    const saved = await serializeXlsx(source, operations, report.digest);
    const reopened = await parseXlsx(saved.bytes);
    expect(reopened.fragments[0]).toMatchObject({ text: 'Ada', readOnly: true });
    expect(reopened.fragments[2]).toMatchObject({ text: 'Grace', readOnly: false });
    await expect(readOoxmlArchive(source)).rejects.toThrow('Protected OOXML content rejected.');
  });
  it('keeps multi-run XLSX rich-text cells read-only and preserves their XML payload', async () => {
    const source = await fixture('rich-text.xlsx');
    const document = await parseXlsx(source);
    const richText = document.fragments.find((fragment) => fragment.text === 'Rich text')!;
    expect(richText.readOnly).toBe(true);
    await expect(preflightXlsx(source, [{ fragmentId: richText.id, replacement: 'flattened' }])).resolves.toMatchObject(
      {
        accepted: false,
        issues: [{ code: 'read-only', fragmentId: richText.id }],
      },
    );

    const editable = document.fragments.find((fragment) => fragment.text === 'Ada')!;
    const operations = [{ fragmentId: editable.id, replacement: 'Grace' }];
    const report = await preflightXlsx(source, operations);
    const output = await serializeXlsx(source, operations, report.digest);
    const richCell = '<c r="C1" t="inlineStr"><is><r><rPr><b/></rPr><t>Rich</t></r><r><t> text</t></r></is></c>';
    expect(
      new TextDecoder().decode((await readOoxmlArchive(output.bytes)).byName.get('xl/worksheets/sheet1.xml')?.data),
    ).toContain(richCell);
  });
  it('serves document views and bytes without writing the fixture', async () => {
    const original = await fixture('slides.md');
    const app = createAuthorDocumentApi({ path, guardedFiles: nodeGuardedFiles, cwd: PACKAGE_ROOT });
    const relativePath = 'tests/fixtures/structured/slides.md';
    const opened = await app.request(routes.documentsOpen.path, {
      method: 'POST',
      body: JSON.stringify({ path: relativePath, format: 'markdown-slides' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(((await opened.json()) as { manifest: { fragmentCount: number } }).manifest.fragmentCount).toBe(2);
    const operations = [{ fragmentId: 'slide:1', replacement: '# API' }];
    const report = preflightMarkdownSlides(original, operations);
    const serialized = await app.request(routes.documentsSerialize.path, {
      method: 'POST',
      body: JSON.stringify({
        path: relativePath,
        format: 'markdown-slides',
        operations,
        preflightDigest: report.digest,
      }),
      headers: { 'content-type': 'application/json' },
    });
    expect(serialized.status).toBe(200);
    expect(await fixture('slides.md')).toEqual(original);
  });
  it('rejects an oversized document before reading it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-'));
    try {
      const target = path.join(root, 'large.csv');
      await fs.writeFile(target, '');
      await fs.truncate(target, AUTHOR_DOCUMENT_MAX_BYTES + 1);
      const response = await createAuthorDocumentApi({ path, guardedFiles: nodeGuardedFiles, cwd: root }).request(
        routes.documentsOpen.path,
        {
          method: 'POST',
          body: JSON.stringify({ path: 'large.csv', format: 'csv' }),
          headers: { 'content-type': 'application/json' },
        },
      );

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({
        error: `Document exceeds the ${AUTHOR_DOCUMENT_MAX_BYTES} byte preview limit.`,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it('opens and range-streams videos above the document cap up to the video cap', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-video-'));
    try {
      const size = AUTHOR_DOCUMENT_MAX_BYTES + 16;
      const clip = path.join(root, 'launch.mp4');
      await fs.writeFile(clip, 'ftyp');
      await fs.truncate(clip, size);
      const huge = path.join(root, 'huge.mp4');
      await fs.writeFile(huge, '');
      await fs.truncate(huge, AUTHOR_VIDEO_MAX_BYTES + 1);
      const app = createAuthorApi({
        path,
        guardedFiles: nodeGuardedFiles,
        cwd: root,
        invocation: { runExit: Effect.runPromiseExit },
      });

      const opened = await app.request(routes.documentsOpen.path, {
        method: 'POST',
        body: JSON.stringify({ path: 'launch.mp4' }),
        headers: { 'content-type': 'application/json' },
      });
      expect(opened.status).toBe(200);
      await expect(opened.json()).resolves.toMatchObject({ path: 'launch.mp4', byteLength: size, alias: 'launch' });

      const unranged = await app.request(`${routes.file.path}?path=launch.mp4`);
      expect(unranged.status).toBe(413);

      const ranged = await app.request(`${routes.file.path}?path=launch.mp4`, { headers: { range: 'bytes=0-' } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-range')).toBe(`bytes 0-${AUTHOR_DOCUMENT_MAX_BYTES - 1}/${size}`);
      expect((await ranged.arrayBuffer()).byteLength).toBe(AUTHOR_DOCUMENT_MAX_BYTES);

      const tooBig = await app.request(routes.documentsOpen.path, {
        method: 'POST',
        body: JSON.stringify({ path: 'huge.mp4' }),
        headers: { 'content-type': 'application/json' },
      });
      expect(tooBig.status).toBe(413);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
