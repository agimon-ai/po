import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EditTracker } from '../src/services/editTracker';
import { FileEditPaths } from '../src/services/fileEditPaths/sync';
import { NodeGitStatusAdapter } from '../src/services/gitStatus/sync';
import { NodeSnapshotStoreAdapter } from '../src/services/snapshotStore/sync';
import { TimelineStore } from '../src/services/timelineStore/sync';
import { NodeTreeManifestAdapter } from '../src/services/treeManifest/sync';
import type { TimelineEvent } from '../src/types/domain';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

let directory: string;
let store: TimelineStore;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-timeline-')));
  // A script's unnamed writes are found through git, so the tree is a repository.
  execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' });
  store = new TimelineStore(nodeEnv);
  store.initialize(path.join(directory, 'timeline.jsonl'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/**
 * A tracker over the real filesystem, with the clock pinned so events order
 * predictably. Its own storage sits inside the repository on purpose: that is
 * where a git worktree puts it, so the exclusion has to hold there.
 */
function createTracker(onChanged?: (paths: readonly string[]) => Promise<void>): EditTracker {
  const timelinePath = path.join(directory, 'timeline.jsonl');
  const snapshotsPath = path.join(directory, 'timeline.blobs');
  const snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
  snapshots.initialize(snapshotsPath);
  let tick = 0;
  const tracker = new EditTracker(nativePath, store, snapshots, new NodeTreeManifestAdapter(nodeEnv), {
    onChanged,
    now: () => {
      tick += 1;
      return tick;
    },
    git: new NodeGitStatusAdapter(nativePath, nodeEnv),
    // Breaks the chain on purpose, so a failed scan fails the test instead of hiding.
    onScanFailed: (error) => {
      throw error;
    },
  });
  tracker.reset({ exclude: [timelinePath, `${timelinePath}.lock`, snapshotsPath] });
  return tracker;
}

function event(overrides: Partial<TimelineEvent> & Pick<TimelineEvent, 'path' | 'tool' | 'at'>): TimelineEvent {
  return { version: 2, origin: 'tool', ...overrides };
}

describe('observed changes', () => {
  it('bounds captures before and after a command and appends in target order', async () => {
    const files = Array.from({ length: 12 }, (_, i) => path.join(directory, String(i)));
    const snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
    snapshots.initialize(path.join(directory, 'blobs'));
    const capture = snapshots.capture.bind(snapshots);
    let peak = 0;
    let active = 0;
    const observed = vi.spyOn(snapshots, 'capture').mockImplementation(async (file) => {
      peak = Math.max(peak, ++active);
      try {
        return await capture(file);
      } finally {
        active--;
      }
    });
    const changed: string[] = [];
    const tracker = new EditTracker(nativePath, store, snapshots, new NodeTreeManifestAdapter(nodeEnv), {
      onChanged: async (paths) => {
        changed.push(...paths);
      },
      onScanFailed: (error) => {
        throw error;
      },
    });
    await tracker.start('call', 'bash', { command: 'tee ' + files.join(' ') }, directory);
    expect(peak).toBe(4);
    peak = 0;
    for (const file of files) fs.writeFileSync(file, file);
    await tracker.end('call', false, directory);
    await tracker.flush();
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(observed).toHaveBeenCalledTimes(files.length * 2);
    expect(active).toBe(0);
    expect(changed).toEqual(files);
  });

  it.each(['exec', 'bash'])('does not attribute another session’s write to a read-only %s', async (tool) => {
    const observed = vi.fn(async (_paths: readonly string[]) => {});
    const reader = createTracker(observed);
    const writer = createTracker();
    const file = path.join(directory, 'other.ts');
    await reader.start('read', tool, { command: ['pwd'], code: 'return 1' }, directory);
    await writer.start('write', 'write', { path: file }, directory);
    fs.writeFileSync(file, 'export const n = 1;');
    await writer.end('write', false, directory);
    await reader.end('read', false, directory);
    await reader.flush();
    expect(observed).not.toHaveBeenCalled();
  });

  it('feeds named writes from a failed command and flush waits for its subscriber', async () => {
    const changed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tracker = createTracker(async (paths) => {
      await gate;
      changed.push(...paths);
    });
    await tracker.start('shell', 'bash', { command: ['echo example > new.ts'] }, directory);
    const file = path.join(directory, 'new.ts');
    fs.writeFileSync(file, 'export const n = 1;');
    await tracker.end('shell', true, directory);
    let flushed = false;
    const flushing = tracker.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);
    release();
    await flushing;
    expect(changed).toEqual([file]);
  });

  it('does not report successful no-op native edits twice', async () => {
    const changed = vi.fn(async (_paths: readonly string[]) => {});
    const tracker = createTracker(changed);
    const file = path.join(directory, 'exact.ts');
    await tracker.start('write', 'write', { path: file }, directory);
    fs.writeFileSync(file, 'same');
    await tracker.end('write', false, directory);
    await tracker.start('edit', 'edit', { path: file }, directory);
    await tracker.end('edit', false, directory);
    expect(changed).toHaveBeenCalledExactlyOnceWith([file]);
  });
});

describe('TimelineStore', () => {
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
    // A command touched this one: the walk saw its modification time move and
    // neither the content hash nor git could show the bytes had changed.
    await store.append(event({ path: '/touched.ts', tool: 'bash', at: 20, origin: 'scan' }));
    expect((await store.list()).map((entry) => entry.path)).toEqual(['/a.ts']);
  });
  it('still reads a version 1 line written before the package learned to snapshot', async () => {
    // A session already running when the package updates keeps appending to the
    // file it opened, so dropping its earlier lines would blank a list mid-session.
    fs.writeFileSync(
      path.join(directory, 'timeline.jsonl'),
      `${JSON.stringify({ version: 1, path: '/legacy.ts', tool: 'edit', at: 5 })}\n`,
    );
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

  it('keeps different session files isolated', async () => {
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    const other = new TimelineStore(nodeEnv);
    other.initialize(path.join(directory, 'other.jsonl'));
    expect(await other.list()).toEqual([]);
  });

  it('records exact edit and write paths only after successful completion', async () => {
    const tracker = createTracker();
    const filePath = path.join(directory, 'edited.ts');
    fs.writeFileSync(filePath, 'before');
    await tracker.start('edit-1', 'edit', { path: filePath }, directory);
    fs.writeFileSync(filePath, 'after');
    await tracker.end('edit-1', false, directory);
    await tracker.flush();
    await tracker.start('write-1', 'write', { path: 'created.ts' }, directory);
    fs.writeFileSync(path.join(directory, 'created.ts'), 'new file');
    await tracker.end('write-1', false, directory);
    await tracker.flush();
    await tracker.start('failed', 'edit', { path: filePath }, directory);
    await tracker.end('failed', true, directory);
    await tracker.flush();
    expect((await store.list()).map((entry) => [entry.path, entry.tool])).toEqual(
      expect.arrayContaining([
        [path.join(directory, 'created.ts'), 'write'],
        [filePath, 'edit'],
      ]),
    );
  });

  it('captures both sides of an edit so the change can be diffed', async () => {
    const tracker = createTracker();
    const filePath = path.join(directory, 'counted.ts');
    fs.writeFileSync(filePath, 'one\ntwo\n');
    await tracker.start('edit-1', 'edit', { path: filePath }, directory);
    fs.writeFileSync(filePath, 'one\ntwo\nthree\n');
    await tracker.end('edit-1', false, directory);
    await tracker.flush();
    const [version] = await store.versions(filePath);
    expect(version?.origin).toBe('tool');
    expect(version?.before).toMatch(/^[0-9a-f]{64}$/u);
    expect(version?.after).toMatch(/^[0-9a-f]{64}$/u);
    expect(version?.additions).toBe(1);
    expect(version?.removals).toBe(0);
  });

  it('records nothing when a tool call left the file exactly as it found it', async () => {
    const tracker = createTracker();
    const filePath = path.join(directory, 'untouched.ts');
    fs.writeFileSync(filePath, 'same');
    await tracker.start('edit-1', 'edit', { path: filePath }, directory);
    await tracker.end('edit-1', false, directory);
    await tracker.flush();
    expect(await store.list()).toEqual([]);
  });

  it('finds a file a bash script wrote, which the command never names', async () => {
    // The agent can put the paths in a script, and reading the command string
    // would see only the script; git status is what finds the write.
    const tracker = createTracker();
    const target = path.join(directory, 'rewritten.txt');
    const untouched = path.join(directory, 'untouched.txt');
    fs.writeFileSync(target, 'before');
    fs.writeFileSync(untouched, 'same');
    await tracker.start('bash-1', 'bash', { command: 'python3 fix.py' }, directory);
    fs.writeFileSync(target, 'after');
    await tracker.end('bash-1', false, directory);
    await tracker.flush();
    expect((await store.list()).map((entry) => entry.path)).toEqual([target]);
    const [version] = await store.versions(target);
    expect(version?.origin).toBe('scan');
    // Found after the fact, so there is no baseline and the surfaces must say so.
    expect(version?.before).toBeUndefined();
  });

  it('does not re-report an edited file under the next bash call', async () => {
    const tracker = createTracker();
    const filePath = path.join(directory, 'edited.ts');
    fs.writeFileSync(filePath, 'before');
    await tracker.start('bash-0', 'bash', { command: 'ls' }, directory);
    await tracker.end('bash-0', false, directory);
    await tracker.flush();
    await tracker.start('edit-1', 'edit', { path: filePath }, directory);
    fs.writeFileSync(filePath, 'after');
    await tracker.end('edit-1', false, directory);
    await tracker.flush();
    await tracker.start('bash-1', 'bash', { command: 'ls' }, directory);
    await tracker.end('bash-1', false, directory);
    await tracker.flush();
    expect((await store.list()).map((entry) => [entry.path, entry.tool, entry.count])).toEqual([[filePath, 'edit', 1]]);
  });

  it('finishes the scan it deferred before the next call reads the baseline', async () => {
    // `end` returns before the scan so a tool result is not held behind it. The
    // next `start` joins the same chain, which is the only thing keeping the
    // deferred scan from attributing the next call's writes to this one.
    const tracker = createTracker();
    const first = path.join(directory, 'first.txt');
    const second = path.join(directory, 'second.txt');
    fs.writeFileSync(first, 'before');

    await tracker.start('bash-1', 'bash', { command: 'one.sh' }, directory);
    fs.writeFileSync(first, 'after');
    await tracker.end('bash-1', false, directory);

    // No flush: the next bracket is what has to wait, not this test.
    await tracker.start('bash-2', 'bash', { command: 'two.sh' }, directory);
    expect((await store.list()).map((entry) => entry.path)).toEqual([first]);

    fs.writeFileSync(second, 'new');
    await tracker.end('bash-2', false, directory);
    await tracker.flush();
    expect((await store.list()).map((entry) => entry.path).sort()).toEqual([first, second].sort());
  });

  it('reports a failed scan and keeps tracking the calls after it', async () => {
    const failures: unknown[] = [];
    let dirtyCalls = 0;
    const snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
    snapshots.initialize(path.join(directory, 'timeline.blobs'));
    const tracker = new EditTracker(nativePath, store, snapshots, new NodeTreeManifestAdapter(nodeEnv), {
      git: {
        unchanged: async () => new Set(),
        // The second ask is bash-1's closing comparison.
        dirty: async () => {
          dirtyCalls += 1;
          if (dirtyCalls === 2) throw new Error('git went away');
          return [];
        },
      },
      onScanFailed: (error) => failures.push(error),
    });
    const filePath = path.join(directory, 'named.txt');

    await tracker.start('bash-1', 'bash', { command: 'make' }, directory);
    await tracker.end('bash-1', false, directory);
    await tracker.flush();
    expect(failures).toEqual([new Error('git went away')]);

    await tracker.start('bash-2', 'bash', { command: 'echo hi > named.txt' }, directory);
    fs.writeFileSync(filePath, 'hi\n');
    await tracker.end('bash-2', false, directory);
    await tracker.flush();
    expect((await store.list()).map((entry) => entry.path)).toEqual([filePath]);
  });
  it('serialises concurrent appends behind its lock, losing none of them', async () => {
    // Subagents fold into the parent's timeline, so several writers really do
    // append at once; the lock is what stops one truncating another's line.
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.append(event({ path: `/file-${String(index)}.ts`, tool: 'edit', at: index })),
      ),
    );
    expect(await store.list()).toHaveLength(12);
  });

  it('breaks a lock an earlier process died holding, instead of failing forever', async () => {
    // A killed writer never unlinks its lock. Before this, the orphan file made
    // every later append to that timeline throw for the life of the machine.
    const lockPath = path.join(directory, 'timeline.jsonl.lock');
    fs.writeFileSync(lockPath, '');
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, stale, stale);
    await store.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    expect((await store.list()).map((entry) => entry.path)).toEqual(['/a.ts']);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('waits on a lock a live writer still holds, and appends once it is released', async () => {
    const lockPath = path.join(directory, 'timeline.jsonl.lock');
    fs.writeFileSync(lockPath, '');
    let done = false;
    const append = store.append(event({ path: '/a.ts', tool: 'edit', at: 10 })).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The lock was written just now, so it is a holder that may still be working.
    expect(done).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
    fs.unlinkSync(lockPath);
    await append;
    expect((await store.list()).map((entry) => entry.path)).toEqual(['/a.ts']);
  });

  it('refuses to work before it has been told which file it owns', async () => {
    const uninitialized = new TimelineStore(nodeEnv);
    await expect(uninitialized.list()).rejects.toThrow('not initialized');
    await expect(uninitialized.append(event({ path: '/a.ts', tool: 'edit', at: 1 }))).rejects.toThrow(
      'not initialized',
    );
  });

  it('answers an empty history for a file in a timeline that was never written', async () => {
    const fresh = new TimelineStore(nodeEnv);
    fresh.initialize(path.join(directory, 'absent.jsonl'));
    expect(await fresh.versions('/a.ts')).toEqual([]);
    // Clearing a timeline that never existed is how a session with no changes ends.
    await expect(fresh.clear()).resolves.toBeUndefined();
  });

  it('clears the root timeline and tolerates one malformed JSONL record', async () => {
    const warn = vi.fn();
    const warnedStore = new TimelineStore(nodeEnv, warn);
    warnedStore.initialize(path.join(directory, 'timeline.jsonl'));
    await warnedStore.append(event({ path: '/a.ts', tool: 'edit', at: 10 }));
    fs.appendFileSync(path.join(directory, 'timeline.jsonl'), '{invalid}\n');
    expect(await warnedStore.list()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    await warnedStore.clear();
    expect(await warnedStore.list()).toEqual([]);
  });

  it.each([
    {
      name: 'reuses the parent key for a child with a parent id',
      sessionId: 'child-session',
      env: { [SUBAGENT_CHILD_ENV]: '1', [SUBAGENT_PARENT_SESSION_ENV]: 'root-session' },
      expected: 'root-session',
    },
    {
      name: 'keeps the child key when the parent id is absent',
      sessionId: 'child-session',
      env: { [SUBAGENT_CHILD_ENV]: '1' },
      expected: 'child-session',
    },
    {
      name: 'keeps an ordinary Pi session key',
      sessionId: 'ordinary-session',
      env: {},
      expected: 'ordinary-session',
    },
  ])('$name', ({ sessionId, env, expected }) => {
    const paths = new FileEditPaths(nativePath, nodeEnv, process.env);
    expect(paths.sessionKey(sessionId, env)).toBe(expected);
  });

  it('roots fallback paths in the discovered Pi agent directory', async () => {
    const agentDirectory = path.join(directory, 'pi-agent');
    fs.mkdirSync(agentDirectory);
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDirectory);
    const paths = new FileEditPaths(nativePath, nodeEnv, process.env);
    const first = await paths.timelinePath(directory, 'session-one');
    const second = await paths.timelinePath(directory, 'session-one');

    expect(first).toBe(second);
    expect(first.startsWith(`${agentDirectory}${path.sep}`)).toBe(true);
    expect(first).not.toContain(`${path.sep}.po${path.sep}`);
    expect(first).toMatch(/\.jsonl$/u);
  });
});
