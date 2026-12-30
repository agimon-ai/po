import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileSystemTimelineStore } from '../../../src/services/fileSystemTimelineStore';
import type { TimelineEvent } from '../../../src/types/domain';

let directory: string;
let timelinePath: string;
let store: FileSystemTimelineStore;

function event(overrides: Partial<TimelineEvent> & Pick<TimelineEvent, 'path' | 'tool' | 'at'>): TimelineEvent {
  return { version: 2, origin: 'tool', ...overrides };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-timeline-'));
  timelinePath = path.join(directory, 'timeline.jsonl');
  store = new FileSystemTimelineStore(createNodePlatform({ homeDirectory: directory }).env(directory));
  store.initialize(timelinePath);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('FileSystemTimelineStore', () => {
  it('deduplicates by path, counts repeats, and orders by the latest edit', async () => {
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    await store.append(event({ path: '/b.ts', tool: 'write', at: 20 }));
    await store.append(event({ path: '/a.ts', tool: 'bash', at: 30, origin: 'scan', verified: true }));
    expect(await store.list()).toEqual([
      { path: '/a.ts', tool: 'bash', at: 30, count: 2 },
      { path: '/b.ts', tool: 'write', at: 20, count: 1 },
    ]);
  });

  it('leaves a scan nothing confirmed out of the list', async () => {
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    await store.append(event({ path: '/touched.ts', tool: 'bash', at: 20, origin: 'scan' }));
    expect((await store.list()).map((entry) => entry.path)).toEqual(['/a.ts']);
  });

  it('still reads a version 1 line written before the package learned to snapshot', async () => {
    fs.writeFileSync(timelinePath, `${JSON.stringify({ version: 1, path: '/legacy.ts', tool: 'edit', at: 5 })}\n`);
    await store.append(event({ path: '/fresh.ts', tool: 'write', at: 9 }));
    expect((await store.list()).map((entry) => entry.path)).toEqual(['/fresh.ts', '/legacy.ts']);
    expect(await store.versions('/legacy.ts')).toEqual([{ index: 1, tool: 'edit', at: 5, origin: 'scan' }]);
  });

  it('numbers one file’s versions oldest first', async () => {
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 30, before: 'x', after: 'y' }));
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10, before: 'w', after: 'x' }));
    await store.append(event({ path: '/b.ts', tool: 'edit', at: 20 }));
    expect((await store.versions('/a.ts')).map((version) => [version.index, version.at])).toEqual([
      [1, 10],
      [2, 30],
    ]);
  });

  it('keeps every line whole when appends overlap', async () => {
    const appends = Array.from({ length: 25 }, (_, index) =>
      store.append(event({ path: `/file-${index}.ts`, tool: 'edit', at: index + 1 })),
    );
    await Promise.all(appends);
    const lines = fs.readFileSync(timelinePath, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(25);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(await store.list()).toHaveLength(25);
  });

  it('keeps different session files isolated', async () => {
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    const other = new FileSystemTimelineStore(createNodePlatform({ homeDirectory: directory }).env(directory));
    other.initialize(path.join(directory, 'other.jsonl'));
    expect(await other.list()).toEqual([]);
  });

  it('refuses to work before it has been told which file it owns', async () => {
    const uninitialized = new FileSystemTimelineStore(createNodePlatform({ homeDirectory: directory }).env(directory));
    await expect(uninitialized.list()).rejects.toThrow('not initialized');
    await expect(uninitialized.append(event({ path: '/a.ts', tool: 'edit', at: 1 }))).rejects.toThrow(
      'not initialized',
    );
  });

  it('answers an empty history for a timeline that was never written, and clears it without failing', async () => {
    const fresh = new FileSystemTimelineStore(createNodePlatform({ homeDirectory: directory }).env(directory));
    fresh.initialize(path.join(directory, 'absent.jsonl'));
    expect(await fresh.versions('/a.ts')).toEqual([]);
    await expect(fresh.clear()).resolves.toBeUndefined();
  });

  it('clears the timeline and tolerates one malformed JSONL record', async () => {
    const warn = vi.fn();
    const warnedStore = new FileSystemTimelineStore(
      createNodePlatform({ homeDirectory: directory }).env(directory),
      warn,
    );
    warnedStore.initialize(timelinePath);
    await warnedStore.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    fs.appendFileSync(timelinePath, '{invalid}\n');
    expect(await warnedStore.list()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    await warnedStore.clear();
    expect(fs.existsSync(timelinePath)).toBe(false);
    expect(await warnedStore.list()).toEqual([]);
  });

  it('surfaces a failure that is not a missing file instead of reading it as an empty timeline', async () => {
    fs.mkdirSync(path.join(directory, 'a-directory.jsonl'));
    const broken = new FileSystemTimelineStore(createNodePlatform({ homeDirectory: directory }).env(directory));
    broken.initialize(path.join(directory, 'a-directory.jsonl'));
    await expect(broken.list()).rejects.toThrow();
  });
});
