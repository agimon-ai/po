import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createAuthorBridgeState } from '../../src/models/authorBridgeState';
import { createAuthorCanvasRegistry } from '../../src/services/authorCanvasRegistry';
import {
  parseStructuredDocument,
  preflightStructuredDocument,
  serializeStructuredDocument,
} from '../../src/services/structuredDocuments';
import {
  AUTHOR_DOCUMENT_MAX_BYTES,
  readDocument,
  readSource,
  resolveDocument,
} from '../../src/services/structuredDocuments/document.edge';
import {
  assertOoxmlKind,
  readOoxmlArchive,
  writeOoxmlArchive,
} from '../../src/services/structuredDocuments/ooxmlArchive.edge';

vi.mock(
  '../../src/services/structuredDocuments/document',
  () => import('../../src/services/structuredDocuments/document.edge'),
);

vi.mock(
  '../../src/services/structuredDocuments/ooxmlArchive',
  () => import('../../src/services/structuredDocuments/ooxmlArchive.edge'),
);

const environment = { HOME: '/home/edge', PI_CODING_AGENT_DIR: '/storage' };
const bytes = (value: string) => new TextEncoder().encode(value);

function virtualFiles() {
  const files = new Map([
    ['/workspace/note.md', bytes('# Note')],
    ['/storage/po-artifacts/s1/review.md', bytes('# Artifact')],
    ['/storage/po-artifacts/s1/workflow/private.md', bytes('# Private')],
    ['/storage/po-artifacts/s2/review.md', bytes('# Other session')],
  ]);
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const missing = () => ({ ok: false as const, error: new Error('missing') });
  const info = (path: string) => ({
    name: path.split('/').at(-1)!,
    path,
    kind: 'file',
    size: files.get(path)!.length,
    mtimeMs: 1,
  });
  const fileSystem = {
    async joinPath(parts: string[]) {
      return ok(posix.join(...parts));
    },
    async canonicalPath(path: string) {
      return files.has(path) || path === '/workspace' || path === '/storage' ? ok(path) : missing();
    },
    async fileInfo(path: string) {
      return files.has(path) ? ok(info(path)) : missing();
    },
    async openBinaryReader(path: string) {
      if (!files.has(path)) return missing();
      return ok({
        async info() {
          return ok(info(path));
        },
        async read(offset: number, count: number) {
          return ok(files.get(path)!.slice(offset, offset + count));
        },
        async close() {
          return ok(undefined);
        },
      });
    },
  } as unknown as FileSystem;
  return { files, fileSystem };
}

describe('Author virtual edge documents', () => {
  it('opens session-owned workspace and artifact canvases through the injected filesystem', async () => {
    const { fileSystem } = virtualFiles();
    const registry = createAuthorCanvasRegistry(
      '/workspace',
      () =>
        createAuthorBridgeState({
          now: Date.now,
          issueToken: () => 'token',
          invocation: { runExit: Effect.runPromiseExit },
          scheduleTimeout: () => () => {},
        }),
      's1',
      environment,
      undefined,
      fileSystem,
      () => ({ path: posix }),
    );
    expect(await registry.open('sub/../note.md')).toMatchObject({
      alias: 'note',
      path: 'note.md',
      byteLength: 6,
      status: 'opening',
    });
    expect(await registry.open('artifact:review.md')).toMatchObject({
      alias: 'review',
      path: 'artifact:review.md',
      byteLength: 10,
    });
    registry.dispose();
  });

  it('requires host Path before resolving session files even under the workspace', async () => {
    const { fileSystem } = virtualFiles();
    await expect(
      resolveDocument('/storage', 'po-artifacts/s2/review.md', 's1', environment, fileSystem),
    ).rejects.toThrow('Author requires the host Path service.');
  });

  it('enforces artifact ownership, workflow privacy and containment', async () => {
    const { fileSystem } = virtualFiles();
    const read = (requested: string) =>
      readDocument('/workspace', requested, 's1', environment, undefined, fileSystem, { path: posix });
    for (const requested of [
      '../outside.txt',
      '/storage/po-artifacts/s2/review.md',
      'artifact:../s2/review.md',
      'artifact:/review.md',
      'artifact:workflow/private.md',
    ])
      await expect(read(requested)).rejects.toThrow();
    expect(
      new TextDecoder().decode(
        await readDocument(
          '/workspace',
          'artifact:workflow/private.md',
          's1',
          environment,
          (relative, kind) => relative === 'workflow/private.md' && kind === 'file',
          fileSystem,
          { path: posix },
        ),
      ),
    ).toBe('# Private');
    await expect(
      resolveDocument('/storage', 'po-artifacts/s2/review.md', 's1', environment, fileSystem, { path: posix }),
    ).rejects.toMatchObject({ status: 403 });
    const source = await resolveDocument('/workspace', 'artifact:review.md', 's1', environment, fileSystem, {
      path: posix,
    });
    expect(source.kind).toBe('artifact');
    await expect(
      readSource({ ...source, realPath: '/storage/po-artifacts/s2/review.md' }, undefined, fileSystem),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects oversized documents before reading their bytes', async () => {
    const { fileSystem, files } = virtualFiles();
    files.set('/workspace/large.png', new Uint8Array(AUTHOR_DOCUMENT_MAX_BYTES + 1));
    await expect(
      readDocument('/workspace', 'large.png', 's1', environment, undefined, fileSystem, { path: posix }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it('keeps Markdown and CSV mutations', async () => {
    const source = bytes('# Heading\n\nText');
    const parsed = await parseStructuredDocument('markdown-slides', source);
    const operation = { fragmentId: parsed.fragments[0]!.id, replacement: 'Changed' };
    const report = await preflightStructuredDocument('markdown-slides', source, [operation]);
    expect(report.accepted).toBe(true);
    const serialized = await serializeStructuredDocument('markdown-slides', source, [operation], report.digest);
    expect(new TextDecoder().decode(serialized.bytes)).toContain('Changed');
    expect((await parseStructuredDocument('csv', bytes('a,b\n1,2'))).manifest.format).toBe('csv');
  });

  it.each(['pptx', 'xlsx'] as const)('round trips %s edits through edge preflight', async (format) => {
    const source = await readFile(new URL('../fixtures/structured/simple.' + format, import.meta.url));
    const parsed = await parseStructuredDocument(format, source);
    const operations = [{ fragmentId: parsed.fragments[0]!.id, replacement: 'Changed' }];
    const report = await preflightStructuredDocument(format, source, operations);
    expect(report.accepted).toBe(true);
    const output = await serializeStructuredDocument(format, source, operations, report.digest);
    expect((await parseStructuredDocument(format, output.bytes)).fragments[0]?.text).toBe('Changed');
    await expect(parseStructuredDocument(format, Uint8Array.of(0))).rejects.toThrow();
  });

  async function docx(xml: string) {
    const entries = [
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
        compressionMethod: 8,
      },
      { name: 'word/document.xml', data: Buffer.from(xml), compressionMethod: 8 },
    ];
    return writeOoxmlArchive({ entries, byName: new Map(entries.map((entry) => [entry.name, entry])) }, new Map());
  }

  it('validates DOCX archives and rejects traversal and compression bombs', async () => {
    const source = Buffer.from(await docx('<document/>'));
    const archive = await readOoxmlArchive(source);
    assertOoxmlKind(archive, 'docx');
    expect(() => assertOoxmlKind(archive, 'xlsx')).toThrow('not a XLSX');
    source.write('../x/', source.lastIndexOf('word/document.xml'));
    await expect(readOoxmlArchive(source)).rejects.toThrow(/path/i);
    await expect(readOoxmlArchive(await docx('<doc>' + 'x'.repeat(100000) + '</doc>'))).rejects.toMatchObject({
      status: 413,
    });
  });

  it.each([
    ['<doc>', 'Malformed XML'],
    ['<!DOCTYPE doc><doc/>', 'Unsafe XML'],
    ['<Relationship TargetMode="Ext&#101;rnal"/>', 'External OOXML'],
    ['<documentProtection/>', 'Protected OOXML'],
  ])('rejects unsafe archive XML: %s', async (xml, message) => {
    await expect(readOoxmlArchive(await docx(xml))).rejects.toThrow(message);
  });
});
