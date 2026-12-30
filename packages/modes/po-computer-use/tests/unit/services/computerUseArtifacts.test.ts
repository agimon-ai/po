import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { COMPUTER_USE_RECORDING_CHUNK_BYTES } from '../../../src/constants/computerUse';
import { createComputerUseArtifacts } from '../../../src/services/computerUseArtifacts';
import type { ComputerUseArtifactBinding } from '../../../src/services/computerUseArtifacts/type';

const { join } = createNodePlatform().path;
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...new TextEncoder().encode('pixels')]);
const PNG_BASE64 = btoa(String.fromCharCode(...PNG));

let home: string;
let root: string;
let binding: ComputerUseArtifactBinding | undefined;
const lifetime = new AbortController();
const artifacts = () =>
  createComputerUseArtifacts(createNodePlatform().path, 'session_1', {}, () => binding, lifetime.signal);

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'po-computer-use-artifacts-')));
  root = join(home, 'artifacts');
  await mkdir(root);
  binding = {
    fs: createNodePlatform().env(home),
    storage: { rootForSession: async () => root },
    signal: new AbortController().signal,
  };
});
afterEach(() => rm(home, { recursive: true, force: true }));

function recording(bytes: Uint8Array, tamper?: (offset: number) => Response | undefined) {
  return {
    artifactId: 'rec_1',
    sizeBytes: bytes.byteLength,
    read: async (range: string) => {
      const [start, end] = /^bytes=(\d+)-(\d+)$/u.exec(range)!.slice(1).map(Number) as [number, number];
      return (
        tamper?.(start) ??
        new Response(bytes.slice(start, end + 1), {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
          },
        })
      );
    },
  };
}

it('saves a PNG under its run folder and rejects other bytes or run ids', async () => {
  const saved = await artifacts().saveScreenshot(PNG_BASE64, 'run_1');
  expect(saved).toMatch(/^artifact:computer-use\/run_1\/screenshot-.+\.png$/u);
  expect(new Uint8Array(await readFile(join(root, saved.slice('artifact:'.length))))).toEqual(PNG);
  await expect(artifacts().saveScreenshot(btoa('not a png'), 'run_1')).rejects.toThrow('PNG');
  await expect(artifacts().saveScreenshot(PNG_BASE64, '../escape')).rejects.toThrow('run id');
  expect(await readdir(join(root, 'computer-use/run_1'))).toHaveLength(1);
});

it('copies a recording in bounded ranges and leaves nothing behind when it changes mid-copy', async () => {
  const bytes = new Uint8Array(COMPUTER_USE_RECORDING_CHUNK_BYTES + 3).map((_, index) => index % 251);
  const saved = await artifacts().saveRecording(recording(bytes));
  expect(saved).toMatch(/^artifact:computer-use\/recording-.+\.mp4$/u);
  expect((await readFile(join(root, saved.slice('artifact:'.length)))).equals(bytes)).toBe(true);
  const changed = recording(bytes, (offset) =>
    offset > 0
      ? new Response('x', {
          status: 206,
          headers: { 'content-range': 'bytes 0-0/1' },
        })
      : undefined,
  );
  await expect(artifacts().saveRecording(changed)).rejects.toThrow('changed');
  expect(await readdir(join(root, 'computer-use'))).toEqual([saved.split('/').at(-1)]);
});

it('refuses to write once the storage binding is gone', async () => {
  binding = undefined;
  await expect(artifacts().saveScreenshot(PNG_BASE64, 'run_1')).rejects.toThrow('unavailable');
});

it('saves trace JSONL and window PNGs beside the recording and refuses other bytes', async () => {
  const jsonl = new TextEncoder().encode('{"sequence":1}\n');
  const trace = await artifacts().saveTraceFile('trace', recording(jsonl), 'rec1');
  expect(trace).toBe('artifact:computer-use/trace-rec1.jsonl');
  expect(new Uint8Array(await readFile(join(root, 'computer-use/trace-rec1.jsonl')))).toEqual(jsonl);
  const image = await artifacts().saveTraceFile('window', { ...recording(PNG), sequence: 2 }, 'rec1');
  expect(image).toBe('artifact:computer-use/window-rec1-2.png');
  await expect(artifacts().saveTraceFile('window', recording(jsonl), 'rec1')).rejects.toThrow('PNG');
  await expect(artifacts().saveTraceFile('trace', recording(jsonl), '../x')).rejects.toThrow('permitted');
  expect((await readdir(join(root, 'computer-use'))).sort()).toEqual(['trace-rec1.jsonl', 'window-rec1-2.png']);
});

it('rejects and cancels an oversized range before publication', async () => {
  let cancelled = false;
  const source = recording(
    new Uint8Array(2),
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 206, headers: { 'content-range': 'bytes 0-1/2' } },
      ),
  );
  await expect(artifacts().saveRecording(source)).rejects.toThrow('exceeds its range');
  expect(cancelled).toBe(true);
  expect(await readdir(join(root, 'computer-use'))).toEqual([]);
});
it('interrupts a stalled stream and removes the temporary file before the next write', async () => {
  const abort = new AbortController();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let cancelled = false;
  const source = recording(
    new Uint8Array(2),
    () =>
      new Response(
        new ReadableStream({
          pull() {
            started();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 206, headers: { 'content-range': 'bytes 0-1/2' } },
      ),
  );
  const store = artifacts();
  const pending = store.saveTraceFile('trace', source, 'run', abort.signal);
  await reading;
  abort.abort();
  await expect(pending).rejects.toBeDefined();
  expect(cancelled).toBe(true);
  expect(await readdir(join(root, 'computer-use'))).toEqual([]);
  await expect(store.saveTraceFile('trace', recording(new Uint8Array([65])), 'run')).resolves.toContain('trace-run');
});
it('validates UTF-8 across trace range boundaries and rejects incomplete final characters', async () => {
  const bytes = new Uint8Array(COMPUTER_USE_RECORDING_CHUNK_BYTES + 1).fill(65);
  bytes.set([0xc3, 0xa9], bytes.length - 2);
  const store = artifacts();
  await store.saveTraceFile('trace', recording(bytes), 'valid');
  expect((await readFile(join(root, 'computer-use/trace-valid.jsonl'))).equals(bytes)).toBe(true);
  await expect(store.saveTraceFile('trace', recording(bytes.slice(0, -1)), 'invalid')).rejects.toThrow();
  expect(await readdir(join(root, 'computer-use'))).toEqual(['trace-valid.jsonl']);
});

it.each(['missing', 'directory', 'redirected', 'short', 'rebound', 'cancelled'])(
  'rejects a %s recording after rename without leaving temporary files',
  async (fault) => {
    const abort = new AbortController();
    const fs = binding!.fs;
    const publish = fs.renameFile.bind(fs);
    vi.spyOn(fs, 'renameFile').mockImplementationOnce(async (from, to, context) => {
      const result = await publish(from, to, context);
      if (fault === 'missing') await rename(to, from);
      if (fault === 'directory') {
        await rm(to);
        await mkdir(to);
      }
      if (fault === 'redirected') {
        const outside = join(home, 'outside');
        await rename(to, outside);
        await symlink(outside, to);
      }
      if (fault === 'short') await truncate(to, 1);
      if (fault === 'rebound') binding = { ...binding! };
      if (fault === 'cancelled') abort.abort();
      return result;
    });
    await expect(artifacts().saveRecording(recording(PNG), abort.signal)).rejects.toBeDefined();
    expect(fs.renameFile).toHaveBeenCalledOnce();
    expect((await readdir(join(root, 'computer-use'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  },
);

it('preserves an existing verified destination on a repeated publication', async () => {
  const store = artifacts();
  const source = recording(new Uint8Array([65]));
  await store.saveTraceFile('trace', source, 'same');
  await expect(store.saveTraceFile('trace', source, 'same')).rejects.toThrow('already in use');
  expect(await readFile(join(root, 'computer-use/trace-same.jsonl'), 'utf8')).toBe('A');
  await expect(store.saveRecording(recording(new Uint8Array()))).rejects.toThrow('permitted size');
});
