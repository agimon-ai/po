import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFileEditsPoApi } from '../../../src/services/fileEditsApi';
import { createFileEditSession, type FileEditSessionContext } from '../../../src/services/fileEditSession';
import { createFileEditStorage as createNodeStorage } from '../../../src/services/fileEditStorage';
import { createFileEditStorage } from '../../../src/services/fileEditStorage/index.edge';
import { routes } from '../../../src/types/apiRoutes';
import type { FileEditsDetailView, FileEditsPreviewView } from '../../../src/types/fileEditsApi';
import type { FileEditStorage } from '../../../src/types/fileEditStorage';

const nativePath = createNodePlatform().path;

const sink = vi.hoisted(() => ({
  recordEvent: vi.fn(async (_name: string, _attributes?: Record<string, unknown>) => {}),
  shutdown: vi.fn(async () => {}),
}));
vi.mock('@agimon-ai/po-core/telemetry', () => ({ createPoTelemetry: () => sink }));

const SESSION_ID = 'edge-session';

let root: string;
let cwd: string;
let environment: Readonly<Record<string, string | undefined>>;
let files: FileSystem;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-edge-')));
  cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  environment = { PI_CODING_AGENT_DIR: path.join(root, 'agent') };
  // Real files, standing in for the file system a Durable Object hands the session.
  files = createNodePlatform({ homeDirectory: root }).env(cwd);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

/** One session over the given storage, driven the way its host drives it. */
function session(storage: FileEditStorage) {
  const publish = vi.fn();
  const executionContext = {
    sessionId: SESSION_ID,
    cwd,
    environment,
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  const context = {
    agent: { context: executionContext },
    host: { context: { ...executionContext, directEvents: { publish } } },
  } as unknown as FileEditSessionContext;
  const plugin = createFileEditSession(context, files, storage);
  const begin = plugin.hooks!.find((candidate) => candidate.event === 'tool_execution_start')!;
  const finish = plugin.hooks!.find((candidate) => candidate.event === 'tool_execution_end')!;
  return {
    publish,
    executionContext,
    start: () => plugin.activities![0]!.start(executionContext),
    /** A tool call that rewrites `filePath`, as the agent's write tool would. */
    async write(id: string, filePath: string, content: string) {
      await begin.handle({ toolCallId: id, toolName: 'write', args: { path: filePath, content } }, executionContext);
      fs.writeFileSync(filePath, content);
      await finish.handle({ toolCallId: id, toolName: 'write', isError: false }, executionContext);
    },
    dispose: () => plugin.onDispose(),
  };
}

async function statePaths(storage: FileEditStorage): Promise<{ timeline: string; snapshots: string }> {
  const paths = storage.paths(environment);
  const key = paths.sessionKey(SESSION_ID);
  return { timeline: await paths.timelinePath(cwd, key), snapshots: await paths.snapshotsPath(cwd, key) };
}

function mountedApi(storage: FileEditStorage) {
  const handler = createFileEditsPoApi(storage).start({
    scope: 'session',
    sessionId: SESSION_ID,
    cwd,
    environment,
    homeDirectory: root,
  } as PoApiContext);
  const get = async <T>(route: 'detail' | 'preview', filePath: string): Promise<{ status: number; body: T }> => {
    const response = await handler.fetch(
      new Request(`http://host${routes[route].path}?${new URLSearchParams({ path: filePath }).toString()}`),
    );
    return { status: response.status, body: (await response.json()) as T };
  };
  return { get };
}

describe('the edge file-edit storage', () => {
  it('needs the session file system, since the edge has no other', () => {
    expect(() => createFileEditStorage(nativePath)).toThrow('requires the session file system');
  });

  it('keeps history through a release, and sweeps nothing a session left', () => {
    const storage = createFileEditStorage(nativePath, files);
    expect(storage.clearOnClose).toBe(false);
    expect(storage.sweepAbandoned).toBeUndefined();
  });

  it('answers git as a tree with no repository does, so no path is vouched for', async () => {
    const tracked = path.join(cwd, 'a.ts');
    fs.writeFileSync(tracked, 'one\n');
    expect(await createFileEditStorage(nativePath, files).git().unchanged(cwd, [tracked])).toEqual(new Set());
  });

  it('names its state from the environment the host admitted, not the process', async () => {
    const storage = createFileEditStorage(nativePath, files);
    const { timeline } = await statePaths(storage);
    expect(timeline.startsWith(path.join(root, 'agent', 'po-file-edit'))).toBe(true);
    expect(await statePaths(createNodeStorage(nativePath, files))).toEqual(await statePaths(storage));
  });
});

describe('releasing and rebuilding a session on the edge storage', () => {
  it('leaves the timeline and snapshots in place when the session is released', async () => {
    const storage = createFileEditStorage(nativePath, files);
    const released = session(storage);
    const stop = await released.start();
    await released.write('one', path.join(cwd, 'a.ts'), 'one\n');
    await stop();
    await released.dispose();

    const { timeline, snapshots } = await statePaths(storage);
    expect(fs.existsSync(timeline)).toBe(true);
    expect(fs.readdirSync(snapshots).length).toBeGreaterThan(0);
  });

  it('is the storage that decides: the Node storage clears the same files on the same release', async () => {
    const storage = createNodeStorage(nativePath, files);
    const released = session(storage);
    const stop = await released.start();
    await released.write('one', path.join(cwd, 'a.ts'), 'one\n');
    await stop();
    await released.dispose();

    const { timeline, snapshots } = await statePaths(storage);
    expect(fs.existsSync(timeline)).toBe(false);
    expect(fs.existsSync(snapshots)).toBe(false);
  });

  it('lists, diffs and keeps appending after the session is rebuilt from nothing but the files', async () => {
    const filePath = path.join(cwd, 'a.ts');
    fs.writeFileSync(filePath, 'zero\n');
    const first = session(createFileEditStorage(nativePath, files));
    const stopFirst = await first.start();
    await first.write('one', filePath, 'one\n');
    await first.write('two', filePath, 'two\n');
    await stopFirst();
    await first.dispose();

    // A new object graph over the same files: nothing in memory survives the release.
    const rebuiltStorage = createFileEditStorage(nativePath, files);
    const detail = await mountedApi(rebuiltStorage).get<FileEditsDetailView>('detail', filePath);
    expect(detail.status).toBe(200);
    expect(detail.body.versions).toHaveLength(2);
    expect(detail.body.versions[1]).toMatchObject({ tool: 'write', additions: 1, removals: 1 });
    expect(detail.body.cumulative).toMatchObject({ additions: 1, removals: 1 });
    expect(detail.body.working.content).toBe('two\n');

    const rebuilt = session(rebuiltStorage);
    const stopRebuilt = await rebuilt.start();
    expect(rebuilt.publish).toHaveBeenCalledWith(expect.any(String), SESSION_ID, {
      items: [expect.objectContaining({ path: filePath, tool: 'write', count: 2 })],
    });
    await rebuilt.write('three', filePath, 'three\n');
    await stopRebuilt();
    await rebuilt.dispose();

    const after = await mountedApi(createFileEditStorage(nativePath, files)).get<FileEditsDetailView>(
      'detail',
      filePath,
    );
    expect(after.body.versions).toHaveLength(3);
    expect(after.body.cumulative).toMatchObject({ additions: 1, removals: 1 });
  });
});

describe('the session storage readable roots', () => {
  let scope: PoServerScope;
  beforeEach(async () => {
    scope = await PoServerScope.open('session');
  });
  afterEach(() => scope.dispose());
  const bind = (planning: { plansDirectory?: string }) =>
    scope.bind(PO_CONFIG_CONTRACT, {
      getSnapshot: () => ({ settings: { modes: { planning: { ...planning } } } }),
    } as unknown as IPoConfigService);
  const request = () => ({ cwd, environment, homeDirectory: root });

  it.each([createFileEditStorage, createNodeStorage])(
    'uses the injected Windows paths for plans (%#)',
    async (storage) => {
      const windows = { ...nativePath, ...path.win32 };
      const homeDirectory = 'C:\\Users\\person';
      const repo = 'D:\\work\\repo';
      const roots = storage(windows, files, scope.service()).readableRoots({
        cwd: repo,
        environment: {},
        homeDirectory,
      });
      const planning = { plansDirectory: '~/plans' };
      await bind(planning);
      expect(await roots()).toEqual([path.win32.resolve(homeDirectory, 'plans')]);
      planning.plansDirectory = '..\\plans';
      expect(await roots()).toEqual([path.win32.resolve(repo, '..\\plans')]);
    },
  );

  it.each([createFileEditStorage, createNodeStorage])(
    'checks live config without reading disk (%#)',
    async (storage) => {
      fs.mkdirSync(path.join(cwd, '.po'));
      fs.writeFileSync(path.join(cwd, '.po', 'config.yaml'), 'modes: {planning: {plansDirectory: /disk}}');
      const read = vi.spyOn(files, 'readTextFile').mockRejectedValue(new Error('No config reads'));
      const roots = storage(nativePath, files, scope.service()).readableRoots(request());
      expect(await roots()).toEqual([]);
      const planning = { plansDirectory: path.join(root, 'first') };
      const release = await bind(planning);
      expect(await roots()).toEqual([planning.plansDirectory]);
      planning.plansDirectory = path.join(root, 'second');
      expect(await roots()).toEqual([planning.plansDirectory]);
      await release();
      expect(await roots()).toEqual([]);
      await bind({});
      expect(await roots()).toEqual([path.join(root, '.po', 'plans')]);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('opens a plan outside the working directory through the preview route', async () => {
    const plans = path.join(root, 'plans');
    const release = await bind({ plansDirectory: plans });
    fs.mkdirSync(plans);
    fs.writeFileSync(path.join(plans, 'plan.md'), '# Plan\n');
    fs.writeFileSync(path.join(root, 'secret.md'), 'secret\n');
    const api = mountedApi(createFileEditStorage(nativePath, files, scope.service()));

    const plan = await api.get<FileEditsPreviewView>('preview', path.join(plans, 'plan.md'));
    expect(plan.status).toBe(200);
    expect(plan.body.working.content).toBe('# Plan\n');
    expect((await api.get('preview', path.join(root, 'secret.md'))).status).toBe(403);
    await release();
    expect((await api.get('preview', path.join(plans, 'plan.md'))).status).toBe(403);
  });
});
