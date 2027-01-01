import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import { Path } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COLLAPSE_KEY_ENV,
  COLLAPSE_KEY_OFF,
  DEFAULT_COLLAPSE_KEY,
  DEFAULT_MAX_WIDGET_LINES,
  DEFAULT_STORE_TTL_MS,
  getMaxWidgetLines,
  getStoreTtlMs,
  MAX_WIDGET_LINES_ENV,
  resolveCollapseKey,
  STORE_TTL_MS_ENV,
} from '../src/exports/config';
import {
  hasStorePathOverride,
  resolveSessionKey,
  resolveStorePath,
  STORE_PATH_ENV,
  sweepStoreFiles,
  createStoreSweeper,
} from '../src/exports/storePaths';
import { TaskStore } from '../src/exports/storeTaskStore';
import { emptyDocument } from '../src/exports/storeTypes';
import { testPath } from './testPath';

const AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';

let directory: string;
const platform = createNodePlatform();
let io: ReturnType<typeof platform.env>;

function writeStore(storePath: string, content: string = JSON.stringify(emptyDocument())): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, content);
}

beforeEach(() => {
  vi.clearAllMocks();
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-task-paths-')));
  io = platform.env(directory);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('resolveStorePath', () => {
  it.each(['C:\\workspace', '\\\\server\\share\\project'])('uses the injected Windows dialect for %s', (root) => {
    const win = Path.make({ ...testPath, ...path.win32 });
    const child = 'nested\\..\\target';
    expect(resolveStorePath(win, root, { [STORE_PATH_ENV]: child })).toBe(path.win32.resolve(root, child));
  });
  it('resolves overrides against the session and never inherits a parent store', () => {
    vi.stubEnv(STORE_PATH_ENV, path.join(directory, 'parent.json'));
    try {
      expect(resolveStorePath(testPath, directory, { [STORE_PATH_ENV]: 'local.json' })).toBe(
        path.join(directory, 'local.json'),
      );
      const store = new TaskStore({
        fileSystem: io,
        hostProcess: process,
        path: testPath,
        cwd: directory,
        homeDirectory: directory,
      });
      store.configureSession('child');
      expect(store.storePath).toBe(path.join(directory, '.po', 'agent', 'po-task', 'child', 'tasks.json'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('honours the environment override above everything else', () => {
    const override = path.join(directory, 'custom', 'store.json');

    expect(resolveStorePath(testPath, directory, { [STORE_PATH_ENV]: override }, 'session-a')).toBe(override);
    expect(hasStorePathOverride({ [STORE_PATH_ENV]: override })).toBe(true);
  });

  it('places the store under the Pi agent directory by root session', () => {
    const agentDirectory = path.join(directory, 'agent');

    expect(resolveStorePath(testPath, directory, { [AGENT_DIR_ENV]: agentDirectory }, 'session-a')).toBe(
      path.join(agentDirectory, 'po-task', 'session-a', 'tasks.json'),
    );
  });

  it.each([
    ['~', os.homedir()],
    ['~/custom-agent', path.join(os.homedir(), 'custom-agent')],
    ['relative-agent', path.join(os.homedir(), 'relative-agent')],
  ])('resolves Pi agent directory override %s', (configured, expectedRoot) => {
    expect(
      resolveStorePath(testPath, directory, { HOME: os.homedir(), [AGENT_DIR_ENV]: configured }, 'session-a'),
    ).toBe(path.join(expectedRoot, 'po-task', 'session-a', 'tasks.json'));
  });

  it("defaults to Po's agent directory", () => {
    expect(resolveStorePath(testPath, directory, { HOME: os.homedir() }, 'session-a')).toBe(
      path.join(os.homedir(), '.po', 'agent', 'po-task', 'session-a', 'tasks.json'),
    );
  });

  it('uses the same Pi store inside and outside a Git repository', () => {
    const agentDirectory = path.join(directory, 'agent');
    const env = { [AGENT_DIR_ENV]: agentDirectory };
    const outside = path.join(directory, 'outside');
    const repository = path.join(directory, 'repository');
    const nested = path.join(repository, 'packages', 'nested');
    fs.mkdirSync(outside);
    fs.mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' });

    expect(resolveStorePath(testPath, nested, env, 'session-a')).toBe(
      resolveStorePath(testPath, outside, env, 'session-a'),
    );
    expect(resolveStorePath(testPath, nested, env, 'session-a')).not.toContain(path.join('.git', 'po-task'));
  });

  it('gives one session tree the same file and isolates another session', () => {
    const env = { [AGENT_DIR_ENV]: path.join(directory, 'agent') };
    const nested = path.join(directory, 'packages', 'nested');
    fs.mkdirSync(nested, { recursive: true });

    expect(resolveStorePath(testPath, nested, env, 'session-a')).toBe(
      resolveStorePath(testPath, directory, env, 'session-a'),
    );
    expect(resolveStorePath(testPath, directory, env, 'session-a')).not.toBe(
      resolveStorePath(testPath, directory, env, 'session-b'),
    );
  });

  it('derives child and root keys without extension ordering', () => {
    expect(resolveSessionKey('root', { [SUBAGENT_PARENT_SESSION_ENV]: 'stale' })).toBe('root');
    expect(resolveSessionKey('child', { [SUBAGENT_CHILD_ENV]: '1', [SUBAGENT_PARENT_SESSION_ENV]: 'root' })).toBe(
      'root',
    );
  });

  it('rejects a blank session id', () => {
    expect(() => resolveStorePath(testPath, directory, {}, '   ')).toThrow('cannot be blank');
  });
});

describe('store retention', () => {
  it('sweeps one store directory at most once an hour, independently of other directories', async () => {
    const current = path.join(directory, 'hourly', 'current', 'tasks.json');
    const other = path.join(directory, 'other-root', 'current', 'tasks.json');
    const now = Date.now();
    const sweepStoreFilesOnce = createStoreSweeper(testPath, io, process);
    const first = sweepStoreFilesOnce(current, 1000, now);
    expect(first).toBeDefined();
    await first;
    expect(sweepStoreFilesOnce(current, 1000, now + 59 * 60 * 1000)).toBeUndefined();
    expect(sweepStoreFilesOnce(other, 1000, now)).toBeDefined();
    expect(sweepStoreFilesOnce(current, 1000, now + 60 * 60 * 1000)).toBeDefined();
    expect(createStoreSweeper(testPath, io, process)(current, 1000, now)).toBeDefined();
  });
  it.each([{ head: 1, tail: 2 }, { head: 3, tail: 2 }, null])(
    'protects pending or interrupted copy queues: %j',
    async (transcriptQueue) => {
      const current = path.join(directory, 'current', 'tasks.json');
      const sibling = path.join(directory, 'inactive', 'tasks.json');
      writeStore(sibling, JSON.stringify({ ...emptyDocument(), transcriptQueue }));
      expect(await sweepStoreFiles(testPath, current, -1, Date.now(), io, process)).toEqual({
        removed: [],
        errors: [],
      });
      expect(fs.existsSync(sibling)).toBe(true);
    },
  );

  it('deletes expired sessions while preserving current, fresh, locked, corrupt, and unrelated entries', async () => {
    const env = { [AGENT_DIR_ENV]: path.join(directory, 'agent') };
    const current = resolveStorePath(testPath, directory, env, 'current');
    const expired = resolveStorePath(testPath, directory, env, 'expired');
    const fresh = resolveStorePath(testPath, directory, env, 'fresh');
    const locked = resolveStorePath(testPath, directory, env, 'locked');
    const corrupt = resolveStorePath(testPath, directory, env, 'corrupt');
    const unrelated = path.join(path.dirname(path.dirname(current)), 'unrelated', 'note.txt');
    for (const file of [current, expired, fresh, locked]) writeStore(file);
    writeStore(corrupt, '{');
    writeStore(unrelated, 'keep');
    fs.writeFileSync(`${locked}.lock`, 'locked');
    const now = Date.now();
    const old = new Date(now - 2000);
    fs.utimesSync(expired, old, old);
    fs.utimesSync(locked, old, old);
    fs.utimesSync(corrupt, old, old);

    const result = await sweepStoreFiles(testPath, current, 1000, now, io, process);

    expect(result.removed).toEqual([path.dirname(expired)]);
    expect(result.errors[0]).toContain(corrupt);
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(locked)).toBe(true);
    expect(fs.existsSync(corrupt)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  it('keeps archived stores through the ledger retention window even with a shorter task TTL', async () => {
    const current = path.join(directory, 'current', 'tasks.json');
    const sibling = path.join(directory, 'inactive-assistant', 'tasks.json');
    const now = Date.now();
    writeStore(
      sibling,
      JSON.stringify({
        ...emptyDocument(),
        completionEvents: [
          {
            taskId: 1,
            transitionId: 'event',
            kind: 'task_completed',
            workspaceId: 'w',
            sessionId: 'inactive-assistant',
            occurredAt: new Date(now).toISOString(),
          },
        ],
      }),
    );
    const after = (days: number) => sweepStoreFiles(testPath, current, 1000, now + days * 86400000, io, process);
    expect((await after(89)).removed).toEqual([]);
    expect((await after(91)).removed).toEqual([path.dirname(sibling)]);
  });

  it.each([
    { status: 'pending' },
    { status: 'in_progress' },
    { status: 'failed' },
    { status: 'unknown' },
    { status: 'completed', delegation: { state: 'completed', delivery: 'pending' } },
    { status: 'completed', delegation: { state: 'running' } },
    { status: 'deleted', delegation: { state: 'requested' } },
    { status: 'completed', delegation: { state: 'unknown' } },
  ])('preserves expired unfinished or unknown work: %j', async (fields) => {
    const current = path.join(directory, 'current', 'tasks.json');
    const sibling = path.join(directory, 'inactive-assistant', 'tasks.json');
    const content = JSON.stringify({
      ...emptyDocument(),
      tasks: [{ id: 1, subject: 'resume later', ...fields }],
    });
    writeStore(sibling, content);
    const now = Date.now();
    const old = new Date(now - 2000);
    fs.utimesSync(sibling, old, old);

    expect(await sweepStoreFiles(testPath, current, 1000, now, io, process)).toEqual({ removed: [], errors: [] });
    expect(fs.readFileSync(sibling, 'utf8')).toBe(content);
    expect(fs.existsSync(`${sibling}.lock`)).toBe(false);
  });

  it.each(['{}', 'null', '{"version":2,"tasks":[]}', '{"version":1,"tasks":[null]}'])(
    'preserves an unknown document: %s',
    async (content) => {
      const current = path.join(directory, 'current', 'tasks.json');
      const sibling = path.join(directory, 'unknown', 'tasks.json');
      writeStore(sibling, content);

      expect(await sweepStoreFiles(testPath, current, -1, Date.now(), io, process)).toEqual({
        removed: [],
        errors: [],
      });
      expect(fs.readFileSync(sibling, 'utf8')).toBe(content);
    },
  );

  it('expires a fully archived graph', async () => {
    const current = path.join(directory, 'current', 'tasks.json');
    const sibling = path.join(directory, 'archived', 'tasks.json');
    writeStore(
      sibling,
      JSON.stringify({
        ...emptyDocument(),
        tasks: [
          { id: 1, subject: 'done', status: 'completed', blockedBy: [2] },
          { id: 2, subject: 'deleted', status: 'deleted' },
        ],
      }),
    );

    expect(await sweepStoreFiles(testPath, current, -1, Date.now(), io, process)).toEqual({
      removed: [path.dirname(sibling)],
      errors: [],
    });
  });

  it('holds the writer lock while inspecting a candidate', async () => {
    const current = path.join(directory, 'current', 'tasks.json');
    const sibling = path.join(directory, 'archived', 'tasks.json');
    writeStore(sibling);
    const read = io.readTextFile.bind(io);
    let writer: Promise<unknown> | undefined;
    vi.spyOn(io, 'readTextFile').mockImplementation(async (target, options) => {
      if (target === sibling && !writer) {
        expect(fs.existsSync(`${sibling}.lock`)).toBe(true);
        writer = new TaskStore({ fileSystem: io, hostProcess: process, path: testPath, storePath: sibling }).mutate(
          (document) => ({
            document: { ...document, tasks: [{ id: 1, subject: 'new work', status: 'pending' }], nextId: 2 },
            value: undefined,
          }),
        );
      }
      return read(target, options);
    });

    // Keep this archived store so the waiting writer can commit after release.
    expect(await sweepStoreFiles(testPath, current, Number.POSITIVE_INFINITY, Date.now(), io, process)).toEqual({
      removed: [],
      errors: [],
    });
    await writer;
    expect(JSON.parse(fs.readFileSync(sibling, 'utf8')).tasks[0].status).toBe('pending');
  });

  it('sweeps expired stores asynchronously', async () => {
    const env = { [AGENT_DIR_ENV]: path.join(directory, 'agent') };
    const current = resolveStorePath(testPath, directory, env, 'current-async');
    const expired = resolveStorePath(testPath, directory, env, 'expired-async');
    writeStore(expired);
    const now = Date.now();
    const old = new Date(now - 2000);
    fs.utimesSync(expired, old, old);

    await expect(sweepStoreFiles(testPath, current, 1000, now, io, process)).resolves.toEqual({
      removed: [path.dirname(expired)],
      errors: [],
    });
  });

  it('reports an unreadable entry and continues removing other expired stores', async () => {
    const env = { [AGENT_DIR_ENV]: path.join(directory, 'agent') };
    const current = resolveStorePath(testPath, directory, env, 'current-error');
    const broken = resolveStorePath(testPath, directory, env, 'broken');
    const expired = resolveStorePath(testPath, directory, env, 'other-expired');
    for (const file of [broken, expired]) writeStore(file);
    const realStat = io.statInfo!.bind(io);
    vi.spyOn(io, 'statInfo').mockImplementation(async (target, options) => {
      if (target === broken) throw new Error('unreadable');
      return realStat(target, options);
    });

    const result = await sweepStoreFiles(testPath, current, -1, Date.now(), io, process);

    expect(result.errors[0]).toContain('unreadable');
    expect(fs.existsSync(expired)).toBe(false);
  });

  it('returns an empty result when the store directory is absent', async () => {
    const current = path.join(directory, 'missing', 'current', 'tasks.json');
    expect(await sweepStoreFiles(testPath, current, 1000, Date.now(), io, process)).toEqual({
      removed: [],
      errors: [],
    });
  });

  it.each(['invalid', '-1', '0'])('falls back for invalid TTL %s', (value) => {
    expect(getStoreTtlMs({ [STORE_TTL_MS_ENV]: value })).toBe(DEFAULT_STORE_TTL_MS);
  });

  it('accepts a positive TTL override', () => {
    expect(getStoreTtlMs({ [STORE_TTL_MS_ENV]: '1234' })).toBe(1234);
  });

  it('rejects a child process without a root session id', () => {
    expect(() => resolveSessionKey('child', { [SUBAGENT_CHILD_ENV]: '1' })).toThrow(SUBAGENT_PARENT_SESSION_ENV);
  });
});

describe('task configuration', () => {
  it.each([
    [{}, DEFAULT_MAX_WIDGET_LINES],
    [{ [MAX_WIDGET_LINES_ENV]: 'invalid' }, DEFAULT_MAX_WIDGET_LINES],
    [{ [MAX_WIDGET_LINES_ENV]: '1' }, 3],
    [{ [MAX_WIDGET_LINES_ENV]: '100' }, 60],
    [{ [MAX_WIDGET_LINES_ENV]: '20' }, 20],
  ])('resolves widget line bounds', (env, expected) => {
    expect(getMaxWidgetLines(env)).toBe(expected);
  });

  it('resolves collapse shortcut defaults, overrides, and off sentinel', () => {
    expect(resolveCollapseKey({})).toBe(DEFAULT_COLLAPSE_KEY);
    expect(resolveCollapseKey({ [COLLAPSE_KEY_ENV]: 'ctrl+x' })).toBe('ctrl+x');
    expect(resolveCollapseKey({ [COLLAPSE_KEY_ENV]: 'OFF' })).toBe(COLLAPSE_KEY_OFF);
  });
});
