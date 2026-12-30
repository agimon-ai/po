import fs from 'node:fs';
import asyncFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileEditPaths } from '../../../src/services/fileEditPaths/sync';
import { createFilesChannel, readSessionFiles } from '../../../src/services/webFilesChannel/sync';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

let root: string;
let timelinePath: string;

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-channel-'));
  timelinePath = path.join(root, 'timeline.jsonl');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A file the timeline names that is actually there, which is what a row requires. */
function place(relative: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'content');
  return filePath;
}

describe('readSessionFiles', () => {
  it('presents the timeline as rows, newest first, relative to the session', async () => {
    const edited = place('src/a.ts');
    const scanned = place('b.txt');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: edited, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        line({ version: 2, path: edited, tool: 'edit', at: 30, origin: 'tool', before: 'b' }),
        line({ version: 2, path: scanned, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    expect(await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).toEqual([
      { path: edited, relPath: path.join('src', 'a.ts'), tool: 'edit', at: 30, count: 2, diffable: true },
      // Found by scanning, so there is no baseline and the row must say so.
      { path: scanned, relPath: 'b.txt', tool: 'bash', at: 20, count: 1, diffable: false },
    ]);
  });

  it('leaves out a scan the tracker could not confirm, and every version 1 bash line', async () => {
    const edited = place('src/a.ts');
    const touched = place('touched.txt');
    const legacy = place('legacy.txt');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: edited, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        // A command moved the modification time; nothing proved the bytes moved.
        line({ version: 2, path: touched, tool: 'bash', at: 20, origin: 'scan' }),
        line({ version: 1, path: legacy, tool: 'bash', at: 30 }),
      ].join(''),
    );
    expect((await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).map((row) => row.relPath)).toEqual([
      path.join('src', 'a.ts'),
    ]);
  });
  it('leaves out a file the session changed and then deleted', async () => {
    const kept = place('kept.ts');
    const removed = place('removed.ts');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        line({ version: 2, path: removed, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    fs.rmSync(removed);
    // The dock lists things to open, and a row that can only answer "this is
    // gone" is a dead end.
    expect((await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).map((row) => row.relPath)).toEqual([
      'kept.ts',
    ]);
  });

  it('leaves out a path the timeline names that is a directory rather than a file', async () => {
    fs.mkdirSync(path.join(root, 'a-directory'));
    fs.writeFileSync(
      timelinePath,
      line({ version: 2, path: path.join(root, 'a-directory'), tool: 'bash', at: 10, origin: 'scan', verified: true }),
    );
    expect(await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).toEqual([]);
  });

  it('filters rows through the project .poignore while preserving visible metadata and order', async () => {
    const kept = place('src/kept.ts');
    const ignored = place('generated.log');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'before' }),
        line({ version: 2, path: ignored, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    fs.writeFileSync(path.join(root, '.poignore'), '*.log\n');

    expect(await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).toEqual([
      { path: kept, relPath: path.join('src', 'kept.ts'), tool: 'edit', at: 10, count: 1, diffable: true },
    ]);
  });

  it('does not fall back to legacy ignore rules', async () => {
    const kept = place('kept.log');
    fs.writeFileSync(
      timelinePath,
      line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'before' }),
    );
    fs.writeFileSync(path.join(root, '.doomignore'), '*.log\n');

    expect((await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).map((row) => row.relPath)).toEqual([
      'kept.log',
    ]);
    expect(fs.readFileSync(path.join(root, '.doomignore'), 'utf8')).toBe('*.log\n');
  });

  it('fails open when .poignore cannot be read', async () => {
    const kept = place('kept.ts');
    fs.writeFileSync(
      timelinePath,
      line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'before' }),
    );
    fs.mkdirSync(path.join(root, '.poignore'));

    expect((await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).map((row) => row.relPath)).toEqual([
      'kept.ts',
    ]);
  });

  it('answers nothing for a session that has changed nothing yet', async () => {
    expect(await readSessionFiles(nativePath, nodeEnv, timelinePath, root)).toEqual([]);
  });
});

describe('createFilesChannel', () => {
  function createHost(): PoHubChannelHost & {
    published: Array<[string, unknown]>;
    emit(sessionId: string, payload: unknown): void;
  } {
    const published: Array<[string, unknown]> = [];
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    return {
      published,
      sessions: () => [],
      directEvents: {
        publish(frameType, sessionId, payload) {
          for (const listener of listeners.get(`${frameType}:${sessionId}`) ?? []) listener(payload);
        },
        subscribe(frameType, sessionId, listener) {
          const key = `${frameType}:${sessionId}`;
          const current = listeners.get(key) ?? new Set<(payload: unknown) => void>();
          current.add(listener);
          listeners.set(key, current);
          return () => {
            current.delete(listener);
            if (current.size === 0) listeners.delete(key);
          };
        },
        close: () => listeners.clear(),
      },
      emit(sessionId, payload) {
        this.directEvents.publish('file_edits', sessionId, payload);
      },
      publish: (sessionId, payload) => published.push([sessionId, payload]),
      requestSessionApi: () => Promise.resolve(Response.json({ error: 'not implemented' }, { status: 501 })),
      onNotice: () => undefined,
    };
  }

  it('seeds durable state and follows direct events until the session leaves', async () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', root);
    const edited = place('a.ts');
    const sessionId = 's1';
    const actualTimelinePath = await new FileEditPaths(nativePath, nodeEnv, process.env).timelinePath(root, sessionId);
    fs.writeFileSync(
      actualTimelinePath,
      line({ version: 2, path: edited, tool: 'edit', at: 1, origin: 'tool', before: 'before' }),
    );
    const host = createHost();
    const source = createFilesChannel(nativePath, nodeEnv).start(host);

    source.sessionAdded?.({ sessionId, cwd: root, environment: { PI_CODING_AGENT_DIR: root } });
    await vi.waitFor(() => expect(host.published).toHaveLength(1));
    expect(source.payloadFor({ sessionId, cwd: root })).toEqual({
      items: [{ path: edited, relPath: 'a.ts', tool: 'edit', at: 1, count: 1, diffable: true }],
    });

    const direct = { items: [{ path: edited, relPath: 'a.ts', tool: 'write', at: 2, count: 2, diffable: true }] };
    host.emit(sessionId, direct);
    expect(source.payloadFor({ sessionId, cwd: root })).toEqual(direct);
    expect(host.published.at(-1)).toEqual([sessionId, direct]);

    source.sessionRemoved?.(sessionId);
    const count = host.published.length;
    host.emit(sessionId, { items: [] });
    expect(host.published).toHaveLength(count);
    expect(source.payloadFor({ sessionId, cwd: root })).toBeUndefined();
  });

  it('ignores malformed direct payloads and closes every subscription', async () => {
    const host = createHost();
    const source = createFilesChannel(nativePath, nodeEnv).start(host);
    source.sessionAdded?.({ sessionId: 's1', cwd: root });
    source.sessionAdded?.({ sessionId: 's2', cwd: root });
    await vi.waitFor(() => expect(host.published).toHaveLength(2));
    const count = host.published.length;

    host.emit('s1', { items: 'invalid' });
    expect(host.published).toHaveLength(count);
    source.close();
    host.emit('s1', { items: [] });
    host.emit('s2', { items: [] });
    expect(host.published).toHaveLength(count);
  });

  it.each(['direct event', 'removal', 'close'] as const)('discards a pending seed after %s', async (action) => {
    let release!: (value: string) => void;
    const pendingPath = new Promise<string>((resolve) => {
      release = resolve;
    });
    vi.spyOn(FileEditPaths.prototype, 'timelinePath').mockReturnValueOnce(pendingPath);
    const read = vi.spyOn(asyncFs, 'readFile').mockResolvedValue('');
    const host = createHost();
    const source = createFilesChannel(nativePath, nodeEnv).start(host);
    const scope = { sessionId: 's1', cwd: root };
    source.sessionAdded?.(scope);
    const direct = { items: [{ path: 'latest.ts' }] };
    if (action === 'direct event') host.emit(scope.sessionId, direct);
    else if (action === 'removal') source.sessionRemoved?.(scope.sessionId);
    else source.close();
    release(timelinePath);
    // Once the path resolves the invalidated seed should skip both timeline and ignore reads.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(read).not.toHaveBeenCalled();
    if (action === 'direct event') {
      expect(host.published).toEqual([[scope.sessionId, direct]]);
      expect(source.payloadFor(scope)).toEqual(direct);
    } else {
      expect(host.published).toEqual([]);
      expect(source.payloadFor(scope)).toBeUndefined();
    }
    source.close();
  });

  it('sends no frame for a session it has never heard from', () => {
    const source = createFilesChannel(nativePath, nodeEnv).start(createHost());
    expect(source.payloadFor({ sessionId: 'unknown', cwd: root })).toBeUndefined();
  });

  it('claims the frame type the plugin manifest declares', () => {
    expect(createFilesChannel(nativePath, nodeEnv).frameType).toBe('file_edits');
  });
});
