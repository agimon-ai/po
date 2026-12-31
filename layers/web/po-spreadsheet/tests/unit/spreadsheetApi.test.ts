import { copyFile, mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

import { makePlatform, replaceRootBoundFile } from '@agimon-ai/po-core/platform';
import { createNodePlatformLayer, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { InflateFailure, InflateLimitExceeded } from '../../src/dataTypes/inflateErrors';
import { SpreadsheetEngineStopped } from '../../src/dataTypes/spreadsheetEngineErrors';
import { archiveParts as inspectArchive, createSpreadsheetApi } from '../../src/services/spreadsheetApi';
import { inflatedLength as inflate } from '../../src/services/spreadsheetApi/host';
import { workerEngine } from '../../src/services/spreadsheetEngine';
import type { SpreadsheetDownload, SpreadsheetEditRequest, SpreadsheetView } from '../../src/types/spreadsheetApi';

const archiveParts = (bytes: Uint8Array) => Effect.runPromise(inspectArchive(bytes));
const inflatedLength = (body: Uint8Array, limit: number) => Effect.runPromise(inflate(body, limit));
const fixture = new URL('../fixtures/spike.xlsx', import.meta.url);
const workerThreads = Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer())).workerThreads;
const engine = (deadlineMs?: number) =>
  workerEngine({
    glue: import.meta.resolve('@agimon-ai/gridcraft-wasm'),
    binary: () => readFile(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm'))),
    workerThreads,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });

/**
 * `zip` with one more entry: its local entries, the new one, then both central directories. `deflate`
 * compresses it; `claim` writes a different uncompressed size into both headers.
 */
function withPart(
  zip: Uint8Array,
  name: string,
  content: string | Buffer,
  { deflate = false, claim }: { deflate?: boolean | Buffer; claim?: number } = {},
): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.byteLength - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  const count = view.getUint16(end + 10, true);
  const directory = view.getUint32(end + 16, true);
  const file = Buffer.from(name);
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const data = Buffer.isBuffer(deflate) ? deflate : deflate ? deflateRawSync(raw) : raw;
  const size = claim ?? raw.length;
  const crc = crc32(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(deflate ? 8 : 0, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(deflate ? 8 : 0, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(size, 24);
  central.writeUInt16LE(file.length, 28);
  central.writeUInt32LE(directory, 42);
  const entries = Buffer.concat([zip.subarray(0, directory), local, file, data]);
  const directories = Buffer.concat([zip.subarray(directory, end), central, file]);
  const tail = Buffer.from(zip.subarray(end, end + 22));
  tail.writeUInt16LE(count + 1, 8);
  tail.writeUInt16LE(count + 1, 10);
  tail.writeUInt32LE(directories.length, 12);
  tail.writeUInt32LE(entries.length, 16);
  return Buffer.concat([entries, directories, tail]);
}

async function setup() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-outside-'));
  await copyFile(fixture, path.join(cwd, 'book.xlsx'));
  await copyFile(fixture, path.join(outside, 'secret.xlsx'));
  await symlink(path.join(outside, 'secret.xlsx'), path.join(cwd, 'link.xlsx'));
  const artifacts = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-artifacts-'));
  await mkdir(path.join(artifacts, 'workflow'));
  await copyFile(fixture, path.join(artifacts, 'shared.xlsx'));
  await copyFile(fixture, path.join(artifacts, 'workflow', 'private.xlsx'));
  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd,
    artifactRoot: artifacts,
    files: { canonical: realpath, size: async (file) => (await stat(file)).size, read: readFile },
    save: ({ root, relative, bytes, expectedSha256 }) =>
      replaceRootBoundFile({
        path,
        root,
        relativePath: relative,
        bytes,
        expectedSha256,
        maxBytes: 25 * 1024 * 1024,
        guardedFiles: nodeGuardedFiles,
      }),
    engine: engine(),
  });
  const edit = (body: Partial<SpreadsheetEditRequest>) =>
    api.app.request('/workbook/edit', { method: 'POST', body: JSON.stringify(body) });
  const open = async (requested: string, sheet = '') =>
    (await (
      await api.app.request(`/workbook?path=${encodeURIComponent(requested)}&sheet=${sheet}`)
    ).json()) as SpreadsheetView;
  return { cwd, artifacts, api, edit, open };
}

it('opens only .xlsx files inside the session workspace or its artifacts', async () => {
  const { api } = await setup();
  const status = async (requested: string) =>
    (await api.app.request(`/workbook?path=${encodeURIComponent(requested)}`)).status;
  for (const requested of [
    '/etc/hosts.xlsx',
    '../book.xlsx',
    'link.xlsx',
    'notes.csv',
    'missing.xlsx',
    'artifact:../book.xlsx',
    'artifact:workflow/private.xlsx',
  ])
    expect(await status(requested)).toBeGreaterThanOrEqual(400);
  expect(await status('artifact:shared.xlsx')).toBe(200);
  const files = { canonical: realpath, size: async (file: string) => (await stat(file)).size, read: readFile };
  const save = () => Promise.reject(new Error('not needed'));
  const request = (artifactRoot?: string) =>
    createSpreadsheetApi({
      invocation: { runExit: Effect.runPromiseExit },
      path,
      cwd: tmpdir(),
      files,
      save,
      engine: engine(),
      ...(artifactRoot === undefined ? {} : { artifactRoot }),
    }).app.request('/workbook?path=artifact%3Ashared.xlsx');
  expect((await request()).status).toBe(400);
  expect((await request(path.join(tmpdir(), 'po-spreadsheet-no-such-folder'))).status).toBe(404);
  await Effect.runPromise(api.close);
});

it('bounds raw deflate output before accepting the workbook', async () => {
  const compressed = deflateRawSync(Buffer.alloc(64 * 1024));
  await expect(inflatedLength(compressed, 64 * 1024)).resolves.toBe(64 * 1024);
  await expect(inflatedLength(compressed, 101)).rejects.toBeInstanceOf(InflateLimitExceeded);
  await expect(inflatedLength(compressed.subarray(0, 5), 64 * 1024)).rejects.toBeInstanceOf(InflateFailure);
});

it('lists archive parts outside a plain workbook', async () => {
  const plain = await readFile(fixture);
  expect(await archiveParts(plain)).toEqual([]);
  expect(await archiveParts(withPart(plain, 'xl/comments1.xml', '<comments/>'))).toEqual(['xl/comments1.xml']);
  const text = Array.from({ length: 400 }, (_, index) => `row ${index} ${(index * 7919) % 1000}`).join('\n');
  expect(await archiveParts(withPart(plain, 'xl/media/a.txt', text, { deflate: true }))).toEqual(['xl/media/a.txt']);
});

it('refuses zip bombs, lying headers, oversized and unsafe archives before the engine', async () => {
  const plain = await readFile(fixture);
  const refusal = async (bytes: Uint8Array) => {
    try {
      await archiveParts(bytes);
    } catch (error) {
      return { status: (error as { status?: number }).status, message: (error as Error).message };
    }
    return undefined;
  };
  // 10 MiB of zeros deflates to about 10 KiB: a ratio near 1000.
  expect(
    await refusal(withPart(plain, 'xl/bomb.xml', Buffer.alloc(10 * 1024 * 1024), { deflate: true })),
  ).toMatchObject({
    status: 413,
    message: expect.stringContaining('expands too far'),
  });
  // The header claims 100 bytes; the stream inflates to 4 KiB.
  expect(
    await refusal(withPart(plain, 'xl/liar.xml', Buffer.alloc(4096, 0x41), { deflate: true, claim: 100 })),
  ).toMatchObject({ status: 413, message: expect.stringContaining('larger than its header says') });
  // 51 parts of 2 MiB, each under the ratio limit (a random byte every 200), together past 100 MiB.
  const part = Buffer.alloc(2 * 1024 * 1024);
  for (let at = 0; at < part.length; at += 200) part[at] = (at * 7919) % 251;
  const compressed = deflateRawSync(part);
  let big: Uint8Array = plain;
  for (let index = 0; index < 51; index += 1)
    big = withPart(big, `xl/media/p${index}.bin`, part, { deflate: compressed });
  expect(big.byteLength).toBeLessThan(25 * 1024 * 1024);
  expect(await refusal(big)).toMatchObject({ status: 413, message: expect.stringContaining('past 100 MiB') });
  for (const name of ['../evil.xml', '/abs.xml', 'xl\\back.xml', 'C:/drive.xml', 'xl/./dot.xml'])
    expect(await refusal(withPart(plain, name, 'x'))).toMatchObject({
      status: 400,
      message: expect.stringContaining('unsafe'),
    });
  expect(await refusal(withPart(plain, 'XL/Workbook.xml', 'x'))).toMatchObject({
    status: 400,
    message: expect.stringContaining('duplicate'),
  });
  expect(await refusal(new Uint8Array(64))).toMatchObject({
    status: 400,
    message: expect.stringContaining('not a ZIP'),
  });
});

it('saves every workspace edit, refuses protected sheets and undoes', async () => {
  const { cwd, api, edit, open } = await setup();
  const opened = await open('book.xlsx');
  expect(opened.sheets).toEqual([
    { name: 'Open', protected: false },
    { name: 'Locked', protected: true },
  ]);
  expect(opened.file).toEqual({ state: 'saved', lossyParts: [] });
  expect(opened.sheet.rows[0]?.[1]).toMatchObject({ text: '4', input: '=A1*2' });

  const edited = (await (
    await edit({ path: 'book.xlsx', sheet: 'Open', edits: [{ kind: 'setCell', cell: 'A1', input: '7' }] })
  ).json()) as SpreadsheetView;
  expect(edited.sheet.rows[0]?.[1]?.text).toBe('14');
  // The file on disk holds the edit: a fresh API reads it back.
  const fresh = await setup();
  await copyFile(path.join(cwd, 'book.xlsx'), path.join(fresh.cwd, 'book.xlsx'));
  expect((await fresh.open('book.xlsx', 'Open')).sheet.rows[0]?.[0]?.text).toBe('7');
  await Effect.runPromise(fresh.api.close);

  const inserted = (await (
    await edit({ path: 'book.xlsx', sheet: 'Open', edits: [{ kind: 'insertRows', at: 1 }] })
  ).json()) as SpreadsheetView;
  expect(inserted.sheet.rows[1]?.[1]?.input).toBe('=A2*2');
  await edit({ path: 'book.xlsx', sheet: 'Open', edits: [{ kind: 'undo' }] });

  const locked = await edit({
    path: 'book.xlsx',
    sheet: 'Locked',
    edits: [{ kind: 'setCell', cell: 'A1', input: '9' }],
  });
  expect(locked.status).toBe(400);
  expect(await locked.json()).toEqual({
    error: 'PROTECTED_SHEET: this sheet is protected in the workbook, so Po keeps it read-only.',
  });
  const batch = await edit({
    path: 'book.xlsx',
    sheet: 'Open',
    edits: [
      { kind: 'setCell', cell: 'C1', input: 'ok' },
      { kind: 'deleteRows', at: 0 },
    ],
  });
  expect(await batch.json()).toEqual({ error: 'Edit 2 of 2: Choose rows or columns inside the sheet.' });
  const stale = await edit({ path: 'book.xlsx', sheet: 'Open', revision: 0, edits: [{ kind: 'undo' }] });
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as { error: string }).error).toMatch(/^STALE_DOCUMENT:/);

  const added = (await (
    await edit({ path: 'book.xlsx', sheet: 'Open', edits: [{ kind: 'addSheet', name: 'Notes' }] })
  ).json()) as SpreadsheetView;
  expect(added.sheet.name).toBe('Notes');

  const sized = (await (
    await edit({
      path: 'book.xlsx',
      sheet: 'Open',
      edits: [
        { kind: 'columnWidth', at: 2, count: 2, size: 150 },
        { kind: 'rowHeight', at: 1, size: 40 },
      ],
    })
  ).json()) as SpreadsheetView;
  expect(sized.sheet.widths.slice(1, 3)).toEqual([150, 150]);
  expect(sized.sheet.heights[0]).toBe(40);
  expect(
    (await edit({ path: 'book.xlsx', sheet: 'Locked', edits: [{ kind: 'columnWidth', at: 1, size: 90 }] })).status,
  ).toBe(400);

  const download = (await (await api.app.request('/workbook/download?path=book.xlsx')).json()) as SpreadsheetDownload;
  expect(download.name).toBe('book (edited).xlsx');
  expect(Buffer.from(download.xlsx, 'base64').subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 3, 4]));
  await Effect.runPromise(api.close);
});

it('never overwrites an artifact or a file changed on disk', async () => {
  const { cwd, artifacts, api, edit, open } = await setup();
  const artifact = await readFile(path.join(artifacts, 'shared.xlsx'));
  expect((await open('artifact:shared.xlsx')).file.state).toBe('readOnly');
  const kept = await edit({
    path: 'artifact:shared.xlsx',
    sheet: 'Open',
    edits: [{ kind: 'setCell', cell: 'A1', input: '7' }],
  });
  expect(kept.status).toBe(200);
  expect(await readFile(path.join(artifacts, 'shared.xlsx'))).toEqual(artifact);
  const copy = await api.app.request('/workbook/download?path=artifact%3Ashared.xlsx');
  const downloaded = (await copy.json()) as SpreadsheetDownload;
  expect(downloaded.name).toBe('shared (edited).xlsx');
  const readback = engine();
  try {
    const book = await readback.open(Buffer.from(downloaded.xlsx, 'base64'));
    const view = JSON.parse(await book.call('view', 'Open', 0, 1, 2)) as Pick<SpreadsheetView, 'sheet'>;
    expect(view.sheet.rows[0]?.[0]).toMatchObject({ text: '7', input: '7' });
    expect(view.sheet.rows[0]?.[1]).toMatchObject({ text: '14', input: '=A1*2' });
  } finally {
    await readback.close();
  }
  expect(await readFile(path.join(artifacts, 'shared.xlsx'))).toEqual(artifact);

  await open('book.xlsx');
  const theirs = Buffer.from('someone else wrote this');
  await writeFile(path.join(cwd, 'book.xlsx'), theirs);
  const conflict = await edit({
    path: 'book.xlsx',
    sheet: 'Open',
    edits: [{ kind: 'setCell', cell: 'A1', input: '7' }],
  });
  expect(conflict.status).toBe(409);
  expect(await readFile(path.join(cwd, 'book.xlsx'))).toEqual(theirs);
  await Effect.runPromise(api.close);
});

it('finishes a paused edit and queued download before freeing an evicted workbook', async () => {
  const bytes = await readFile(fixture);
  const worker = engine();
  let markPaused!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let saves = 0;
  let freed = 0;
  const notices: string[] = [];
  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    onNotice: (message) => notices.push(message),
    path,
    cwd: '/workspace',
    artifactRoot: '/artifacts',
    // In-memory file reads let the request reach the queue without filesystem timing.
    files: { canonical: async (file) => file, size: async () => bytes.length, read: async () => bytes },
    save: () => Promise.reject(new Error('Artifacts must not be overwritten')),
    engine: {
      open: async (data) => {
        const book = await worker.open(data);
        return {
          free: () => {
            freed += 1;
            book.free();
            throw new Error('private workbook path');
          },
          call: async (method, ...args) => {
            if (method === 'save') saves += 1;
            const result = await book.call(method, ...args);
            if (method === 'set_cell' && args[1] === 'A1') {
              markPaused();
              await resumed;
            }
            return result;
          },
        };
      },
      close: () => worker.close(),
    },
  });
  try {
    const editing = api.app.request('/workbook/edit', {
      method: 'POST',
      body: JSON.stringify({
        path: 'artifact:shared.xlsx',
        sheet: 'Open',
        edits: [
          { kind: 'setCell', cell: 'A1', input: '7' },
          { kind: 'setCell', cell: 'C1', input: '=B1+1' },
        ],
      }),
    });
    await paused;
    const downloading = api.app.request('/workbook/download?path=artifact%3Ashared.xlsx');
    // Drain the request's resolved file/open promises while the first edit stays paused.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Opening four more books evicts the original from the session cache.
    for (let index = 0; index < 4; index++) {
      expect((await api.app.request(`/workbook?path=other${index}.xlsx`)).status).toBe(200);
    }
    expect(freed).toBe(0);
    expect(saves).toBe(0);
    resume();
    expect((await editing).status).toBe(200);
    const response = await downloading;
    expect(response.status).toBe(200);
    expect(saves).toBe(1);
    expect(freed).toBe(1);
    expect(notices).toEqual(['Spreadsheet workbook cleanup failed.']);
    const downloaded = (await response.json()) as SpreadsheetDownload;
    const book = await worker.open(Buffer.from(downloaded.xlsx, 'base64'));
    const view = JSON.parse(await book.call('view', 'Open', 0, 1, 3)) as Pick<SpreadsheetView, 'sheet'>;
    expect(view.sheet.rows[0]?.map((cell) => cell?.text)).toEqual(['7', '14', '15']);
    expect(view.sheet.rows[0]?.[2]?.input).toBe('=B1+1');
  } finally {
    resume();
    await Effect.runPromise(api.close);
  }
});

it('reopens persisted reads once after idle eviction but never substitutes disk for unsaved edits', async () => {
  const bytes = await readFile(fixture);
  const worker = engine();
  let opens = 0;
  let stopped = false;
  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd: '/workspace',
    artifactRoot: '/artifacts',
    files: { canonical: async (file) => file, size: async () => bytes.length, read: async () => bytes },
    save: () => Promise.reject(new Error('Unexpected write')),
    engine: {
      open: async (data) => {
        opens++;
        const book = await worker.open(data);
        return {
          free: () => book.free(),
          call: async (method, ...args) => {
            if (stopped) throw new SpreadsheetEngineStopped({ message: 'ENGINE_STOPPED: lost handle' });
            return book.call(method, ...args);
          },
        };
      },
      close: () => worker.close(),
    },
  });
  try {
    const read = () => api.app.request('/workbook?path=book.xlsx');
    expect((await read()).status).toBe(200);
    await worker.close();
    expect((await read()).status).toBe(200);
    expect(opens).toBe(2);
    await worker.close();
    expect((await api.app.request('/workbook/download?path=book.xlsx')).status).toBe(200);
    expect(opens).toBe(3);
    stopped = true;
    expect((await read()).status).toBe(503);
    expect(opens).toBe(4);
    stopped = false;
    const edit = await api.app.request('/workbook/edit', {
      method: 'POST',
      body: JSON.stringify({
        path: 'artifact:book.xlsx',
        sheet: 'Open',
        edits: [{ kind: 'setCell', cell: 'A1', input: '12' }],
      }),
    });
    expect(edit.status).toBe(200);
    await worker.close();
    expect((await api.app.request('/workbook/download?path=artifact%3Abook.xlsx')).status).toBe(503);
    expect(opens).toBe(5);
  } finally {
    await Effect.runPromise(api.close);
  }
});

it('asks before saving a workbook the engine may simplify', async () => {
  const { cwd, api, edit, open } = await setup();
  const rich = withPart(await readFile(fixture), 'xl/comments1.xml', '<comments/>');
  await writeFile(path.join(cwd, 'rich.xlsx'), rich);
  expect((await open('rich.xlsx')).file).toEqual({ state: 'consent', lossyParts: ['xl/comments1.xml'] });
  await edit({ path: 'rich.xlsx', sheet: 'Open', edits: [{ kind: 'setCell', cell: 'A1', input: '7' }] });
  expect(await readFile(path.join(cwd, 'rich.xlsx'))).toEqual(rich);

  const agreed = await api.app.request('/workbook/consent', {
    method: 'POST',
    body: JSON.stringify({ path: 'rich.xlsx', sheet: 'Open' }),
  });
  expect(((await agreed.json()) as SpreadsheetView).file.state).toBe('saved');
  expect(await readFile(path.join(cwd, 'rich.xlsx'))).not.toEqual(rich);
  await Effect.runPromise(api.close);
});

it('stops a call past its deadline and starts a fresh worker', async () => {
  const bytes = await readFile(fixture);
  const slow = engine(1);
  await expect(slow.open(bytes)).rejects.toThrow(/^TIMEOUT:/);
  await slow.close();

  const { cwd, api, open } = await setup();
  const stuck = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd,
    files: { canonical: realpath, size: async (file) => (await stat(file)).size, read: readFile },
    save: () => Promise.reject(new Error('not needed')),
    engine: engine(1),
  });
  const timedOut = await stuck.app.request('/workbook?path=book.xlsx');
  expect(timedOut.status).toBe(503);
  await Effect.runPromise(stuck.close);

  const fresh = engine();
  const book = await fresh.open(bytes);
  await fresh.close();
  await expect(book.call('view', 'Open', 0, 1, 1)).rejects.toBeInstanceOf(SpreadsheetEngineStopped);
  const reopened = await fresh.open(bytes);
  expect(JSON.parse(await reopened.call('view', 'Open', 0, 1, 2)).sheet.rows[0][1].text).toBe('4');
  await fresh.close();
  expect((await open('book.xlsx')).sheet.name).toBe('Open');
  await Effect.runPromise(api.close);
});

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('shares a cold open across cancellation and drains an admitted edit without replaying a cancelled waiter', async () => {
  const bytes = await readFile(fixture);
  const opening = gate();
  const ready = gate();
  const editing = gate();
  const resume = gate();
  const worker = engine();
  const calls: string[] = [];
  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd: '/workspace',
    files: { canonical: async (file) => file, size: async () => bytes.length, read: async () => bytes },
    save: async () => {
      calls.push('write');
      return 'next';
    },
    engine: {
      open: async (data) => {
        calls.push('open');
        opening.resolve();
        await ready.promise;
        const book = await worker.open(data);
        return {
          free: () => book.free(),
          call: async (method, ...args) => {
            calls.push(method);
            const result = await book.call(method, ...args);
            if (method === 'set_cell') {
              editing.resolve();
              await resume.promise;
            }
            return result;
          },
        };
      },
      close: () => {
        calls.push('close');
        return worker.close();
      },
    },
  });
  const edit = (signal: AbortSignal) =>
    api.app.request('/workbook/edit', {
      signal,
      method: 'POST',
      body: JSON.stringify({ path: 'book.xlsx', sheet: 'Open', edits: [{ kind: 'setCell', cell: 'A1', input: '7' }] }),
    });
  const first = new AbortController();
  const admitted = new AbortController();
  const queued = new AbortController();
  try {
    const read = api.app.request('/workbook?path=book.xlsx', { signal: first.signal });
    await opening.promise;
    const writing = edit(admitted.signal);
    first.abort();
    expect((await read).ok).toBe(false);
    ready.resolve();
    await editing.promise;
    const waiting = edit(queued.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    queued.abort();
    expect((await waiting).ok).toBe(false);
    admitted.abort();
    const closing = Effect.runPromise(api.close);
    expect(calls).toEqual(['open', 'set_cell']);
    resume.resolve();
    await writing;
    await closing;
    expect(calls).toEqual(['open', 'set_cell', 'save', 'write', 'view', 'close']);
    expect((await api.app.request('/workbook?path=book.xlsx')).status).toBe(503);
  } finally {
    ready.resolve();
    resume.resolve();
    await worker.close();
  }
});

it('settles all pending worker requests on timeout and recovers on the same engine', async () => {
  const bytes = await readFile(fixture);
  const binary = gate<Uint8Array>();
  const worker = workerEngine({
    glue: import.meta.resolve('@agimon-ai/gridcraft-wasm'),
    binary: () => binary.promise,
    workerThreads,
    deadlineMs: 1000,
  });
  try {
    const pending = await Promise.allSettled([worker.open(bytes), worker.open(bytes)]);
    for (const result of pending)
      expect(result).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringMatching(/^TIMEOUT:/) }),
      });
    binary.resolve(await readFile(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm'))));
    const book = await worker.open(bytes);
    expect(JSON.parse(await book.call('view', 'Open', 0, 1, 1)).sheet.name).toBe('Open');
  } finally {
    await worker.close();
  }
});

it('fails cleanly with SpreadsheetEngineStopped when WorkerThreads is not injected', async () => {
  const bytes = await readFile(fixture);
  const worker = workerEngine({
    glue: import.meta.resolve('@agimon-ai/gridcraft-wasm'),
    binary: () => readFile(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm'))),
  });
  await expect(worker.open(bytes)).rejects.toThrow(SpreadsheetEngineStopped);
  await worker.close();
});
