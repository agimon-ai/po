import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessActivity, PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { PO_SPACE_CONTRACT, type PoSpaceService } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { Effect, Logger, Path, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { ARTIFACT_SCAN_DEBOUNCE_MS, MAX_PREVIEW_BYTES, TEMP_TRIM_INTERVAL_MS } from '../src/constants/artifacts';
import { ArtifactAccessError } from '../src/dataTypes/artifactAccessErrors';
import { temporaryFileReference } from '../src/extensions/workspaces/sessions/(frontend)/_lib/temporaryFiles';
import { apiContracts } from '../src/schemas/apiContracts';
import { ARTIFACTS_CONTRACT } from '../src/schemas/artifactsContract';
import { MAX_CONTENT_BYTES, MAX_RANGED_VIDEO_BYTES } from '../src/schemas/fileLimits';
import { createArtifactsChannel } from '../src/services/artifactChannel';
import * as rawFiles from '../src/services/artifactFiles';
import { createArtifactStorage as rawCreateArtifactStorage } from '../src/services/artifacts';
import {
  createArtifactApi as rawCreateArtifactApi,
  createArtifactsApi as rawCreateArtifactsApi,
} from '../src/services/artifactsApi';
import { createArtifactSession, type ArtifactSessionInput } from '../src/services/artifactSession';
import type { ArtifactPreview, ArtifactSnapshot } from '../src/types/artifacts';
import { testPath } from './testPath';

const files: typeof rawFiles = {
  ...rawFiles,
  ensureArtifactRoot: (p, r, f = nodeArtifactFiles) => rawFiles.ensureArtifactRoot(p, r, f),
  openArtifact: (p, r, req, vis, f = nodeArtifactFiles, opt) => rawFiles.openArtifact(p, r, req, vis, f, opt),
  writeArtifactText: (p, r, req, txt, f = nodeArtifactFiles) => rawFiles.writeArtifactText(p, r, req, txt, f),
  createArtifactText: (p, r, req, txt, f = nodeArtifactFiles, opt) =>
    rawFiles.createArtifactText(p, r, req, txt, f, opt),
  removeArtifact: (p, r, req, f = nodeArtifactFiles) => rawFiles.removeArtifact(p, r, req, f),
  moveArtifact: (p, src, dst, req, vis, f = nodeArtifactFiles) => rawFiles.moveArtifact(p, src, dst, req, vis, f),
  listArtifactSessions: (p, env, f = nodeArtifactFiles) => rawFiles.listArtifactSessions(p, env, f),
  listArtifacts: (p, r, vis, sig, f = nodeArtifactFiles, opt) => rawFiles.listArtifacts(p, r, vis, sig, f, opt),
  trimTemporaryFiles: (p, r, sid, opt) => rawFiles.trimTemporaryFiles(p, r, sid, { fs: nodeArtifactFiles, ...opt }),
  resolveArtifactRevealPath: (p, r, req, f = nodeArtifactFiles) => rawFiles.resolveArtifactRevealPath(p, r, req, f),
  openArtifactDownload: (p, r, req, f = nodeArtifactFiles, vis, max) =>
    rawFiles.openArtifactDownload(p, r, req, f, vis, max),
};

const createArtifactStorage: typeof rawCreateArtifactStorage = (p, env, f = nodeArtifactFiles, linked) =>
  rawCreateArtifactStorage(p, env, f, linked);

const createArtifactsApi: typeof rawCreateArtifactsApi = (p, r, opt) =>
  rawCreateArtifactsApi(p, r, { fs: nodeArtifactFiles, ...opt });

const createArtifactApi: typeof rawCreateArtifactApi = (p, storage, space, reveal, share, audit) =>
  rawCreateArtifactApi(
    p,
    storage ?? createArtifactStorage(testPath, environment, nodeArtifactFiles),
    space,
    reveal,
    share,
    audit,
  );

let home: string;
let root: string;
let hostRoot: string;
let environment: Record<string, string>;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-artifacts-'));
  environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
  root = files.artifactRoot(testPath, 'session_1', environment);
  hostRoot = files.hostArtifactRoot(testPath, environment);
  await files.ensureArtifactRoot(testPath, root);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

async function write(name: string, content: string | Uint8Array, modifiedAt = 1000) {
  const target = path.join(root, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  await fs.utimes(target, modifiedAt / 1000, modifiedAt / 1000);
  return target;
}

function request(route: string, requested?: string, headers?: Record<string, string>) {
  return createArtifactsApi(testPath, root).request(
    `http://po.test${route}${requested === undefined ? '' : `?path=${encodeURIComponent(requested)}`}`,
    { headers },
  );
}

function runtimeContext(sessionId = 'session_1') {
  return {
    sessionId,
    environment,
    cwd: home,
    client: { setStatus: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
}

/** The session's file access, recording which folders are open. */
function fileAccessStub() {
  const open: string[] = [];
  return {
    open,
    register(directory: string) {
      open.push(directory);
      return () => open.splice(open.indexOf(directory), 1);
    },
    roots: () => [...open],
  };
}

function viewedSession(input: ArtifactSessionInput, storage = createArtifactStorage(testPath, environment)) {
  const demand = storage.listDemand!.acquire('session_1');
  const runtime = createArtifactSession(testPath, input, storage);
  return {
    ...runtime,
    onDispose: () => {
      demand.release();
      return runtime.onDispose();
    },
  };
}

function pluginContext(publish = vi.fn(), fileAccess = fileAccessStub()): ArtifactSessionInput {
  return {
    host: { context: { environment, directEvents: { publish } } } as unknown as ArtifactSessionInput['host'],
    agent: undefined,
    fileAccess: fileAccess as unknown as NonNullable<ArtifactSessionInput['fileAccess']>,
  };
}

/** po-space as artifacts sees it: Personal resolves to the host shelf and moves use the guarded move. */
const spaceStub = () =>
  ({
    spaces: async () => [{ id: 'personal', label: 'Personal' }],
    resolve: async () => ({ root: hostRoot }),
    moveIn: async (_caller: unknown, id: string, source: { root: string; path: string; visible?: never }) => ({
      path: source.path,
      reference: `@space:${id}/${source.path}`,
      ...(await files.moveArtifact(testPath, source.root, hostRoot, source.path, source.visible)),
    }),
    registerProvider: () => () => undefined,
  }) as unknown as PoSpaceService;

/** Follows a session runtime in a session scope whose host binds po/space, as a host with po-space selected does. */
async function bindSpace(runtime: { bind: (scope: PoServerScope) => () => void }) {
  const host = await PoServerScope.open('host');
  await host.bind(PO_SPACE_CONTRACT, spaceStub());
  const scope = await PoServerScope.open('session', host);
  scope.own(runtime.bind(scope));
  return { dispose: () => host.dispose() };
}

/** A served level with this package installed; API mounts start through the agent's activities, as a live session does. */
async function mountPlugin(
  level: 'host' | 'session',
  context: Record<string, unknown>,
  options: { parent?: PoServerScope; registerApi?: (api: PoApi) => void; tracer?: Tracer.Tracer } = {},
) {
  const registration = () => ({ mounted: true, dispose: () => undefined });
  const host = {
    scope: level,
    context: { scope: level, sessionId: 'session_1', environment, onNotice: () => undefined, ...context },
    registerApi: (api: PoApi) => {
      options.registerApi?.(api);
      return registration();
    },
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const scope = await PoServerScope.open(level, options.parent);
  const platform = createNodePlatform({ homeDirectory: home });
  await scope.serve({
    host,
    platform: options.tracer
      ? {
          ...platform,
          telemetry: {
            tracer: options.tracer,
            logger: Logger.make(() => undefined),
            endpointSource: 'none',
            flush: vi.fn(),
          },
        }
      : platform,
  });
  if (level === 'session') {
    const agent = {
      forOwner: () => agent,
      registerHook: registration,
      registerActivity: (activity: PoHeadlessActivity) => {
        if (activity.name.startsWith('api:')) void activity.start({} as PoHeadlessExecutionContext);
        return registration();
      },
      registerResource: registration,
      registerTool: registration,
      registerToolRestriction: registration,
    } as unknown as PoHeadlessHostService;
    await scope.bind(PoHeadlessHost, agent);
  }
  await scope.install([serverPlugin], { onNotice: context.onNotice as ((message: string) => void) | undefined });
  return scope;
}

describe('session artifacts', () => {
  it('honors home overrides, validates IDs, and separates sessions without lossy names', () => {
    expect(root).toBe(path.join(environment.PI_CODING_AGENT_DIR!, 'po-artifacts', 'session_1'));
    expect(files.artifactRoot(testPath, 'fork_1', environment)).not.toBe(root);
    expect(files.artifactRoot(testPath, 'session_1', { HOME: home, PO_HOME: '~/custom' })).toBe(
      path.join(home, 'custom', 'agent', 'po-artifacts', 'session_1'),
    );
    for (const id of ['', '.', '..', 'a/b', 'a.b', 'a b'])
      expect(() => files.artifactRoot(testPath, id, environment)).toThrow('Invalid artifact session identity');
  });

  it('reports temporary cleanup failures without replacing the original write error', async () => {
    const original = new Error('rename failed');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(original);
    vi.spyOn(fs, 'unlink').mockRejectedValueOnce(Object.assign(new Error('cleanup failed'), { code: 'EIO' }));
    const warning = once(process, 'warning');

    await expect(files.writeArtifactText(testPath, root, 'note.md', 'draft')).rejects.toBe(original);
    await expect(warning).resolves.toEqual([
      expect.objectContaining({ code: 'PO_ARTIFACT_CLEANUP', message: expect.stringContaining('EIO') }),
    ]);
    await expect(fs.stat(path.join(root, 'note.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('lists nested regular files by newest mtime and path tie-break, with distinct duplicate names', async () => {
    await write('old.md', 'old', 1000);
    await write('a/report.md', 'first', 3000);
    await write('b/report.md', 'second', 3000);
    await write('new.md', 'new', 4000);
    await fs.symlink(path.join(root, 'old.md'), path.join(root, 'link.md'));
    await fs.symlink(path.join(root, 'a'), path.join(root, 'linked'));
    const snapshot = await files.listArtifacts(testPath, root);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.items.map((item) => item.path)).toEqual(['new.md', 'a/report.md', 'b/report.md', 'old.md']);
    expect(snapshot.items.slice(0, 3)).toHaveLength(3);
    expect(snapshot.items[1]).toMatchObject({ name: 'report.md', size: 5, modifiedAt: 3000 });
    expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
  });

  it('bounds metadata fanout within a scan', async () => {
    for (let index = 0; index < 20; index++) await write(index + '.txt', 'saved');
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      if (!String(args[0]).endsWith('.txt')) return lstat(...args);
      peak = Math.max(++active, peak);
      try {
        await gate;
        return await lstat(...args);
      } finally {
        active--;
      }
    });
    const result = files.listArtifacts(testPath, root);
    try {
      await vi.waitFor(() => expect(active).toBe(8));
    } finally {
      release();
    }
    expect((await result).items).toHaveLength(20);
    expect(peak).toBe(8);
    expect(active).toBe(0);
  });

  it('keeps the shared walk alive when its first reader cancels', async () => {
    await write('saved.md', 'saved');
    const controller = new AbortController();
    const reason = new Error('reader left');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readdir = fs.readdir;
    const reads = vi.spyOn(fs, 'readdir').mockImplementationOnce(async (...args) => {
      await gate;
      return readdir(...args);
    });
    const first = files.listArtifacts(testPath, root, undefined, controller.signal);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
    const joined = vi.fn(() => 1);
    const second = files.listArtifacts(testPath, root, undefined, undefined, undefined, {
      workflowPolicyRevision: joined,
    });
    await vi.waitFor(() => expect(joined).toHaveBeenCalled());
    controller.abort(reason);
    try {
      await expect(first).rejects.toBe(reason);
    } finally {
      release();
    }
    expect((await second).items.map((item) => item.path)).toEqual(['saved.md']);
    expect(reads).toHaveBeenCalledOnce();
  });

  it('does not join or cache an obsolete walk after invalidation', async () => {
    await write('old.md', 'old');
    const readdir = fs.readdir;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let captured = false;
    const reads = vi.spyOn(fs, 'readdir').mockImplementationOnce(async (...args) => {
      const entries = await readdir(...args);
      captured = true;
      await gate;
      return entries;
    });
    const old = files.listArtifacts(testPath, root);
    await vi.waitFor(() => expect(captured).toBe(true));
    await write('new.md', 'new');
    files.invalidateArtifactListCache(testPath, root);
    try {
      expect((await files.listArtifacts(testPath, root)).items).toHaveLength(2);
    } finally {
      release();
    }
    expect((await old).items).toHaveLength(1);
    expect((await files.listArtifacts(testPath, root)).items).toHaveLength(2);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('retries a failed directory read on the next request', async () => {
    await write('saved.md', 'saved');
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(new Error('read failed'));
    expect(await files.listArtifacts(testPath, root)).toEqual({ items: [], error: 'read failed' });
    expect((await files.listArtifacts(testPath, root)).items).toHaveLength(1);
  });

  it('bounds linked discovery and keeps results ordered despite a missing folder', async () => {
    const links = Array.from({ length: 10 }, (_, index) => ({ id: String(index), name: 'child', root }));
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reader = vi.spyOn(rawFiles, 'listArtifacts').mockImplementation(async () => {
      peak = Math.max(++active, peak);
      await gate;
      active--;
      return { items: [{ path: 'x', name: 'x', size: 1, modifiedAt: 1 }] };
    });
    reader.mockResolvedValueOnce({ items: [], error: 'missing' });
    const app = createArtifactsApi(testPath, root, {
      linked: async () => links,
      invocation: { runExit: Effect.runPromiseExit },
    });
    const result = app.request('http://po.test/?scope=linked');
    try {
      await vi.waitFor(() => expect(active).toBe(4));
    } finally {
      release();
    }
    const body = (await (await result).json()) as ArtifactSnapshot;
    expect(body.items.map((item) => item.path)).toEqual(links.slice(1).map((link) => link.id + '/x'));
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });

  it('marks a linked list incomplete when any child list was cut short', async () => {
    const links = ['a', 'b'].map((id) => ({ id, name: id, root }));
    const app = createArtifactsApi(testPath, root, {
      linked: async () => links,
      invocation: { runExit: Effect.runPromiseExit },
    });
    const reader = vi.spyOn(rawFiles, 'listArtifacts').mockResolvedValue({ items: [] });
    const read = async () => (await app.request('http://po.test/?scope=linked')).json() as Promise<ArtifactSnapshot>;
    expect((await read()).truncated).toBeUndefined();
    reader.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [], truncated: true });
    expect((await read()).truncated).toBe(true);
  });

  it('cancels a directory scan before opening any more files', async () => {
    await write('saved.md', 'saved');
    const entries = await fs.readdir(root, { withFileTypes: true, encoding: 'buffer' });
    const controller = new AbortController();
    const reason = new Error('Scan cancelled');
    vi.spyOn(fs, 'readdir').mockImplementationOnce(async () => {
      controller.abort(reason);
      return entries;
    });
    const open = vi.spyOn(fs, 'open');
    await expect(files.listArtifacts(testPath, root, undefined, controller.signal)).rejects.toBe(reason);
    expect(open).not.toHaveBeenCalled();
  });

  it('hides copies still being written but lists real dotfiles', async () => {
    await write('generated-images/.image-promotion-1.tmp', 'partial', 1000);
    await write('style-system-renders/.id.uuid.tmp', 'partial', 1000);
    await write('.env.example', 'kept', 1000);
    await write('notes.tmp', 'kept', 1000);
    const snapshot = await files.listArtifacts(testPath, root);
    expect(snapshot.items.map((item) => item.path).sort()).toEqual(['.env.example', 'notes.tmp']);
  });
  it('preserves prior prompt guidance and creates the advertised session directory', async () => {
    const runtime = createArtifactSession(testPath, pluginContext(), createArtifactStorage(testPath, environment));
    const context = runtimeContext('not_started');
    const patch = await runtime.beforeAgentStart.handle({ systemPrompt: 'Prior guidance' }, context);
    const prompt = (patch as { systemPrompt: string }).systemPrompt;
    const target = files.artifactRoot(testPath, context.sessionId, environment);
    expect(prompt).toContain(`Prior guidance\n\nSession artifact folder: ${target}`);
    expect(prompt).toContain('user-designated artifacts');
    expect(prompt).toContain('ordinary repository source edits');
    expect((await fs.stat(target)).isDirectory()).toBe(true);
    expect(await runtime.beforeAgentStart.handle({ systemPrompt: prompt }, context)).toEqual({ systemPrompt: prompt });
    await runtime.onDispose();
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it('lists only on demand, never for read-only tools, and releases snapshots when the last viewer leaves', async () => {
    vi.useFakeTimers();
    const storage = createArtifactStorage(testPath, environment);
    let receive: ((value: unknown) => void) | undefined;
    const publish = vi.fn();
    const send = vi.fn((_type: string, _id: string, value: unknown) => receive?.(value));
    const runtime = createArtifactSession(testPath, pluginContext(send), storage);
    const context = runtimeContext();
    const list = vi.spyOn(rawFiles, 'listArtifacts');
    const channel = createArtifactsChannel(testPath, { root: storage }).start({
      directEvents: {
        subscribe: (_type: string, _id: string, listener: (value: unknown) => void) => {
          receive = listener;
          return () => {
            receive = undefined;
          };
        },
      },
      publish,
    } as unknown as PoHubChannelHost);
    const scope = { sessionId: 'session_1', cwd: home, environment };
    await runtime.activity.start(context);
    await runtime.toolExecutionEnd.handle({ toolName: 'bash' }, context);
    storage.notifyChanged(scope.sessionId);
    await vi.advanceTimersByTimeAsync(2000);
    expect(list).not.toHaveBeenCalled();
    channel.viewerChanged!(scope, true);
    channel.viewerChanged!(scope, true);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(list).toHaveBeenCalledOnce();
    for (const toolName of ['read', 'grep', 'find', 'ls', 'discover', 'load_skill'])
      await runtime.toolExecutionEnd.handle({ toolName }, context);
    await vi.advanceTimersByTimeAsync(2000);
    expect(list).toHaveBeenCalledOnce();
    await runtime.toolExecutionEnd.handle({ toolName: 'bash' }, context);
    channel.viewerChanged!(scope, false);
    expect(channel.payloadFor(scope)).toBeUndefined();
    await write('new.md', 'text');
    storage.notifyChanged(scope.sessionId);
    await vi.advanceTimersByTimeAsync(2000);
    expect(list).toHaveBeenCalledOnce();
    channel.viewerChanged!(scope, true);
    await vi.waitFor(() =>
      expect(channel.payloadFor(scope)).toMatchObject({ items: [expect.objectContaining({ path: 'new.md' })] }),
    );
    expect(list).toHaveBeenCalledTimes(2);
    channel.close();
    await runtime.onDispose();
  });

  it('publishes changed snapshots, refreshes after tools, and stops without deleting documents', async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const list = vi.spyOn(rawFiles, 'listArtifacts');
    const fileAccess = fileAccessStub();
    const runtime = viewedSession(pluginContext(publish, fileAccess));
    const space = await bindSpace(runtime);
    const context = runtimeContext();
    const stop = await runtime.activities[0]!.start(context);
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        'artifacts',
        'session_1',
        {
          items: [],
          spaces: [{ id: 'personal', label: 'Personal' }],
        },
        { retain: false },
      ),
    );
    // A paired client may open the artifact folder and each space folder only while the activity runs.
    expect(fileAccess.open.toSorted()).toEqual(
      [files.artifactRoot(testPath, 'session_1', environment), hostRoot].toSorted(),
    );
    await write('deliverable.md', 'saved');
    await runtime.toolExecutionEnd.handle({}, context);
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        'artifacts',
        'session_1',
        expect.objectContaining({ items: [expect.objectContaining({ path: 'deliverable.md' })] }),
        { retain: false },
      ),
    );
    // Tool completion republishes even an unchanged snapshot so an open temporary view refetches.
    const publicationCount = publish.mock.calls.length;
    await runtime.toolExecutionEnd.handle({}, context);
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(publicationCount + 1));
    await runtime.onDispose();
    await space.dispose();
    await stop();
    expect(fileAccess.open).toEqual([]);
    const stoppedCount = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(list).toHaveBeenCalledTimes(stoppedCount);
    expect(await fs.readFile(path.join(root, 'deliverable.md'), 'utf8')).toBe('saved');
    const resumed = viewedSession(pluginContext(publish));
    publish.mockClear();
    await resumed.activities[0]!.start(context);
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        'artifacts',
        'session_1',
        expect.objectContaining({ items: [expect.objectContaining({ path: 'deliverable.md' })] }),
        { retain: false },
      ),
    );
    await resumed.onDispose();
  });

  it('rescans when another writer reports a change, and stops listening on close', async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const storage = createArtifactStorage(testPath, environment);
    const runtime = viewedSession(pluginContext(publish), storage);
    const stop = await runtime.activities[0]!.start(runtimeContext());
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await write('videos/launch/renders/launch.mp4', 'mp4');
    storage.notifyChanged('session_1');
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        'artifacts',
        'session_1',
        expect.objectContaining({ items: [expect.objectContaining({ path: 'videos/launch/renders/launch.mp4' })] }),
        { retain: false },
      ),
    );
    await stop();
    const count = publish.mock.calls.length;
    storage.notifyChanged('session_1');
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    expect(publish).toHaveBeenCalledTimes(count);
    await runtime.onDispose();
  });

  it('scans once per burst of tool calls, never polls, and never lists the temporary folder', async () => {
    vi.useFakeTimers();
    environment.PO_SESSION_TEMP_DIR = path.join(home, 'temporary');
    await fs.mkdir(environment.PO_SESSION_TEMP_DIR);
    const publish = vi.fn();
    const runtime = viewedSession(pluginContext(publish));
    const space = await bindSpace(runtime);
    const context = runtimeContext();
    await runtime.activities[0]!.start(context);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    publish.mockClear();
    const schedule = vi.spyOn(globalThis, 'setTimeout');
    const list = vi.spyOn(rawFiles, 'listArtifacts');
    await fs.writeFile(path.join(environment.PO_SESSION_TEMP_DIR, 'note.txt'), 'temporary');
    for (let call = 0; call < 5; call += 1) await runtime.toolExecutionEnd.handle({}, context);
    expect(schedule).toHaveBeenCalledExactlyOnceWith(expect.any(Function), ARTIFACT_SCAN_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    // Tool completion republishes even an unchanged snapshot so an open temporary view refetches.
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        'artifacts',
        'session_1',
        {
          items: [],
          spaces: [{ id: 'personal', label: 'Personal' }],
          temporaryRoot: environment.PO_SESSION_TEMP_DIR,
        },
        { retain: false },
      ),
    );
    expect(list.mock.calls.every(([, target]) => target === root || target === hostRoot)).toBe(true);
    // An idle session never rescans on its own.
    const scans = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS * 60);
    expect(list).toHaveBeenCalledTimes(scans);
    expect(vi.getTimerCount()).toBe(0);
    // A steady stream of tool calls still rescans once per window rather than waiting for a pause.
    for (let step = 0; step < 4; step += 1) {
      await runtime.toolExecutionEnd.handle({}, context);
      await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS / 2);
    }
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3));
    await runtime.onDispose();
    await space.dispose();
  });

  it('keeps a tool completion that lands during a scan', async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const runtime = viewedSession(pluginContext(publish));
    const context = runtimeContext();
    let resolve!: (value: { items: [] }) => void;
    const list = vi.spyOn(rawFiles, 'listArtifacts').mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await runtime.activities[0]!.start(context);
    const sessionScans = () => list.mock.calls.filter(([, target]) => target === root).length;
    await vi.waitFor(() => expect(sessionScans()).toBe(1));
    await runtime.toolExecutionEnd.handle({}, context);
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    resolve({ items: [] });
    await vi.waitFor(() => expect(sessionScans()).toBe(2));
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    await runtime.onDispose();
  });

  it('opens the session before its initial artifact scan finishes and cancels the scan on close', async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const fileAccess = fileAccessStub();
    const runtime = viewedSession(pluginContext(publish, fileAccess));
    const space = await bindSpace(runtime);
    let resolve!: (value: { items: [] }) => void;
    const list = vi.spyOn(rawFiles, 'listArtifacts').mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    let started = false;
    const sessionScans = () => list.mock.calls.filter(([, target]) => target === root).length;
    const opening = Promise.resolve(runtime.activities[0]!.start(runtimeContext())).then(() => {
      started = true;
    });
    try {
      await vi.waitFor(() => expect(sessionScans()).toBe(1));
      await vi.waitFor(() => expect(started).toBe(true));
      expect(fileAccess.open.toSorted()).toEqual([root, hostRoot].toSorted());
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await runtime.onDispose();
      await space.dispose();
      resolve({ items: [] });
      await opening;
    }
    expect(list.mock.calls[0]![3]?.aborted).toBe(true);
    expect(fileAccess.open).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10000);
    expect(sessionScans()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['dispose', 'restart'] as const)('does not wait for a scan on tool completion or %s', async (ending) => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const runtime = viewedSession(pluginContext(publish));
    const context = runtimeContext();
    const stop = await runtime.activities[0]!.start(context);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    let resolve!: (value: { items: [] }) => void;
    const list = vi.spyOn(rawFiles, 'listArtifacts').mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await runtime.toolExecutionEnd.handle({}, context);
    await vi.advanceTimersByTimeAsync(ARTIFACT_SCAN_DEBOUNCE_MS);
    if (ending === 'dispose') await runtime.onDispose();
    else {
      await stop();
      await runtime.activities[0]!.start(context);
    }
    expect(list.mock.calls[0]![3]?.aborted).toBe(true);
    const count = publish.mock.calls.length;
    resolve({ items: [] });
    await list.mock.results[0]!.value;
    expect(publish).toHaveBeenCalledTimes(count);
    await runtime.onDispose();
  });
});

describe('bounded artifact APIs', () => {
  it('reads text, lists all files and provides MIME-safe bounded byte ranges', async () => {
    await write('docs/report.md', 'abcdefghij');
    expect(await (await request('/')).json()).toMatchObject({
      items: [expect.objectContaining({ path: 'docs/report.md' })],
    });
    expect(await (await request('/preview', 'docs/report.md')).json()).toMatchObject({
      path: 'docs/report.md',
      content: 'abcdefghij',
      mimeType: 'text/markdown; charset=utf-8',
    });
    const response = await request('/content', 'docs/report.md', { Range: 'bytes=2-5' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('cdef');
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(response.headers.get('content-length')).toBe('4');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toContain('attachment;');
    expect(
      (await request('/content', 'docs/report.md', { Range: 'bytes=0-1', 'If-Match': response.headers.get('etag')! }))
        .status,
    ).toBe(206);
    expect((await request('/content', 'docs/report.md', { 'If-Match': 'stale' })).status).toBe(412);
    expect(await (await request('/content', 'docs/report.md', { Range: 'bytes=-3' })).text()).toBe('hij');
    expect((await request('/content', 'docs/report.md', { Range: 'bytes=11-12' })).status).toBe(416);
    expect((await request('/content', 'docs/report.md', { Range: 'bytes=-0' })).status).toBe(416);
  });

  it('fits artifact previews before serving ranges and reuses the cached conversion without changing downloads', async () => {
    // Uncompressed 24-bit BMP with aligned rows.
    const bmp = Buffer.alloc(54 + 2400 * 1200 * 3);
    bmp.write('BM');
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeUInt32LE(2400, 18);
    bmp.writeUInt32LE(1200, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    const target = await write('wide.bmp', '');
    await fs.writeFile(target, bmp);
    const entries = new Map<string, import('@agimon-ai/po-core/serverPlugin').PoWorkspaceCacheEntry>();
    const app = createArtifactsApi(testPath, root, {
      previewCache: {
        async getOrCompute(key, produce) {
          const cached = entries.get(key.fingerprint);
          if (cached) return cached;
          const value = await produce(new AbortController().signal);
          const entry = { ...value, digest: key.fingerprint, byteLength: value.bytes.length, hit: false };
          entries.set(key.fingerprint, entry);
          return entry;
        },
      },
    });
    const url = '/content?path=wide.bmp&preview=image';
    const preview = await app.request(url);
    expect(preview.status).toBe(200);
    const bytes = Buffer.from(await preview.arrayBuffer());
    expect(bytes.length).toBeLessThan(1024 * 1024);
    expect(preview.headers.get('content-type')).toBe('image/png');
    expect(bytes.readUInt32BE(16)).toBe(1200);
    expect(bytes.readUInt32BE(20)).toBe(600);
    const part = await app.request(url, { headers: { Range: 'bytes=0-7', 'If-Match': preview.headers.get('etag')! } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(0, 8));
    expect(entries.size).toBe(1);
    const original = await app.request('/content?path=wide.bmp');
    expect(Buffer.from(await original.arrayBuffer()).equals(bmp)).toBe(true);
    bmp[54] = 255;
    await fs.writeFile(target, bmp);
    await app.request(url);
    expect(entries.size).toBe(2);
  });

  it('closes a paused large image on request abort without waiting for reader cancellation', async () => {
    await fs.truncate(await write('large.png', ''), 16 * 1024 * 1024);
    const closed = vi.fn();
    const app = createArtifactsApi(testPath, root, {
      fs: {
        ...nodeArtifactFiles,
        async openContainedRead(directory, segments) {
          const handle = await nodeArtifactFiles.openContainedRead(directory, segments);
          return {
            ...handle,
            async close() {
              await handle.close();
              closed();
            },
          };
        },
      },
    });
    const controller = new AbortController();
    const response = await app.request('/content?path=large.png', { signal: controller.signal });
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      controller.abort();
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it('streams bounded chunks and fails rather than mixing revisions', async () => {
    const target = await write('large.bin', '');
    await fs.truncate(target, 4 * 1024 * 1024);
    const response = await request('/content', 'large.bin', { Range: 'bytes=1-' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-length')).toBe('4194303');
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeLessThanOrEqual(1024 * 1024);
    await fs.truncate(target, 0);
    await expect(reader.read()).rejects.toThrow('changed during download');
  });

  it('lists and reads artifact file links without exposing private, missing or directory targets', async () => {
    const original = await write('docs/report.md', 'linked content');
    await write('workflow/private.md', 'private');
    await fs.symlink('docs/report.md', path.join(root, 'shortcut.md'));
    await fs.link(original, path.join(root, 'hardlink.md'));
    await fs.symlink('workflow/private.md', path.join(root, 'private-link.md'));
    await fs.symlink('missing.md', path.join(root, 'broken.md'));
    await fs.symlink('docs', path.join(root, 'linked-folder'));
    const outside = path.join(home, 'outside.md');
    await fs.writeFile(outside, 'outside');
    await fs.symlink(path.relative(root, outside), path.join(root, 'outside-link.md'));
    await fs.symlink('outside-link.md', path.join(root, 'chain.md'));
    await fs.symlink(home, path.join(root, 'outside-folder'));
    await fs.symlink('loop.md', path.join(root, 'loop.md'));
    const handler = createArtifactApi(testPath).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
    } satisfies PoApiContext);
    const read = (route: string, name?: string) => {
      const url = `http://po.test${route}${name === undefined ? '' : `?path=${encodeURIComponent(name)}`}`;
      return handler.fetch(new Request(url) as unknown as Parameters<typeof handler.fetch>[0]);
    };

    const { items } = (await (await read('/')).json()) as { items: { path: string }[] };
    expect(items.map((item) => item.path).sort()).toEqual([
      'chain.md',
      'docs/report.md',
      'hardlink.md',
      'outside-link.md',
      'shortcut.md',
    ]);
    for (const [name, expected] of [
      ['shortcut.md', 'linked content'],
      ['hardlink.md', 'linked content'],
      ['outside-link.md', 'outside'],
      ['chain.md', 'outside'],
    ]) {
      expect(await (await read('/preview', name)).json()).toMatchObject({ path: name, content: expected });
      const content = await read('/content', name);
      expect(content.status).toBe(200);
      expect(await content.text()).toBe(expected);
    }
    expect((await read('/content', 'private-link.md')).status).toBe(403);
    expect((await read('/content', 'broken.md')).status).toBe(404);
    expect((await read('/content', 'loop.md')).status).toBe(403);
    expect((await read('/content', 'linked-folder/report.md')).status).toBe(403);
    expect((await read('/content', 'outside-folder')).status).toBe(404);
    expect((await read('/content', 'outside-folder/outside.md')).status).toBe(403);
    expect((await request('/content', 'shortcut.md')).status).toBe(403);
    expect((await request('/content', 'outside-link.md')).status).toBe(403);
  });

  it('hides reserved workflow paths and symlink aliases immediately on warm cache hit and in-flight linked fanout when policy is disposed', async () => {
    await write('docs/public.md', 'public');
    await write('workflow/private.md', 'secret');
    await fs.symlink('workflow/private.md', path.join(root, 'private-link.md'));
    const childRoot = path.join(path.dirname(root), 'child_1');
    await fs.mkdir(path.join(childRoot, 'workflow'), { recursive: true });
    await fs.writeFile(path.join(childRoot, 'workflow/child-secret.md'), 'child-secret');
    await fs.writeFile(path.join(childRoot, 'child-public.md'), 'child-public');

    let releaseLinked!: () => void;
    const linkedGate = new Promise<void>((resolve) => {
      releaseLinked = resolve;
    });
    let linkedCalls = 0;
    const storage = createArtifactStorage(testPath, environment, undefined, async () => {
      linkedCalls += 1;
      if (linkedCalls === 1) await linkedGate;
      return [{ id: 'child_1', name: 'Child', root: childRoot }];
    });
    const disposePolicy = storage.registerWorkflowVisibility(() => true);
    const handler = createArtifactApi(testPath, storage).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
    } satisfies PoApiContext);
    const fetchJson = async (url: string) =>
      (await handler.fetch(new Request(url) as unknown as Parameters<typeof handler.fetch>[0])).json() as Promise<{
        items: { path: string }[];
      }>;

    // Warm the cache while policy is active: both workflow/private.md and private-link.md are visible.
    const warmBefore = await fetchJson('http://po.test/');
    expect(warmBefore.items.map((item) => item.path).sort()).toEqual([
      'docs/public.md',
      'private-link.md',
      'workflow/private.md',
    ]);

    // Start linked fanout while policy is active, then dispose the policy mid-flight.
    const inFlightLinked = fetchJson('http://po.test/?scope=linked');
    await vi.waitFor(() => expect(linkedCalls).toBe(1));
    disposePolicy();
    releaseLinked();

    const linkedResult = await inFlightLinked;
    expect(linkedResult.items.map((item) => item.path)).toEqual(['child_1/child-public.md']);

    // Warm cache hit immediately hides both reserved workflow paths and symlink aliases.
    const warmAfter = await fetchJson('http://po.test/');
    expect(warmAfter.items.map((item) => item.path)).toEqual(['docs/public.md']);
  });

  it('does not follow a replacement ancestor of an external file target', async () => {
    const outside = path.join(home, 'outside');
    const other = path.join(home, 'other');
    await fs.mkdir(outside);
    await fs.mkdir(other);
    await fs.writeFile(path.join(outside, 'report.md'), 'original');
    await fs.writeFile(path.join(other, 'report.md'), 'replacement');
    await fs.symlink(path.join(outside, 'report.md'), path.join(root, 'linked.md'));
    const realOutside = await fs.realpath(outside);
    const originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (
        !replaced &&
        (String(target) === path.join(realOutside, 'report.md') || String(target).endsWith('/outside'))
      ) {
        replaced = true;
        await fs.rename(outside, path.join(home, 'old-outside'));
        await fs.symlink(other, outside);
      }
      return originalOpen(target, flags, mode);
    });
    const response = await createArtifactsApi(testPath, root, { readOptions: { followFileSymlinks: true } }).request(
      '/preview?path=linked.md',
    );
    expect(replaced).toBe(true);
    expect([403, 404]).toContain(response.status);
    expect(await response.text()).not.toContain('replacement');
  });
  it('rejects missing, traversal, absolute, sibling-session, symlink and directory reads', async () => {
    await write('docs/report.md', 'safe');
    const outside = path.join(home, 'secret.txt');
    await fs.writeFile(outside, 'private');
    await fs.symlink(outside, path.join(root, 'escape.txt'));
    await fs.symlink(path.dirname(outside), path.join(root, 'escape'));
    for (const route of ['/preview', '/content']) {
      for (const invalid of [
        '../secret.txt',
        '/tmp/secret.txt',
        '..\\secret.txt',
        'a\0b',
        '../other-session/report.md',
      ])
        expect((await request(route, invalid)).status).toBe(400);
      expect((await request(route, 'escape.txt')).status).toBe(403);
      expect((await request(route, 'escape/secret.txt')).status).toBe(403);
      expect((await request(route, 'docs')).status).toBe(404);
      expect((await request(route, 'missing')).status).toBe(404);
      expect((await request(route)).status).toBe(400);
    }
  });

  it('names a folder so a link can say so, and keeps missing, slashed and private paths as they were', async () => {
    await write('docs/report.md', 'safe');
    await fs.mkdir(path.join(root, 'empty'));
    for (const folder of ['docs', 'empty']) {
      const response = await request('/preview', folder);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'This is a folder.', code: 'folder' });
    }
    const missing = await request('/preview', 'missing');
    expect(await missing.json()).not.toHaveProperty('code');
    // The trailing slash stays an invalid path on the server; the client strips it before asking.
    expect((await request('/preview', 'docs/')).status).toBe(400);
    // A folder behind a symlink is refused before it could be named.
    await fs.symlink(path.join(root, 'docs'), path.join(root, 'linked-docs'));
    const linked = await request('/preview', 'linked-docs');
    expect(linked.status).toBe(403);
    expect(await linked.json()).not.toHaveProperty('code');
  });

  it('rejects an ancestor replaced by a symlink between canonicalization and open', async () => {
    await write('docs/report.md', 'safe');
    const outside = path.join(home, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'report.md'), 'private');
    const realRoot = await fs.realpath(root);
    const originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (!replaced && (String(target) === path.join(realRoot, 'docs/report.md') || String(target).endsWith('/docs'))) {
        replaced = true;
        await fs.rename(path.join(root, 'docs'), path.join(root, 'original-docs'));
        await fs.symlink(outside, path.join(root, 'docs'));
      }
      return originalOpen(target, flags, mode);
    });
    const response = await request('/preview', 'docs/report.md');
    expect(replaced).toBe(true);
    expect([403, 404]).toContain(response.status);
    expect(await response.text()).not.toContain('private');
  });

  it('does not admit a symlinked session root', async () => {
    await fs.rm(root, { recursive: true });
    await fs.symlink(home, root);
    expect((await request('/preview', 'secret.txt')).status).toBe(403);
    expect(await files.listArtifacts(testPath, root)).toMatchObject({
      items: [],
      error: 'The artifact folder is unavailable.',
    });
    await expect(files.ensureArtifactRoot(testPath, root)).rejects.toThrow();
  });

  it('reports oversized and binary previews without loading oversized payloads', async () => {
    await write('binary.bin', new Uint8Array([1, 0, 3]));
    expect(await (await request('/preview', 'binary.bin')).json()).toMatchObject({
      unavailable: true,
      reason: 'This artifact is binary.',
    });
    const target = await write('large.txt', '');
    await fs.truncate(target, MAX_PREVIEW_BYTES + 1);
    expect(await (await request('/preview', 'large.txt')).json()).toMatchObject({ unavailable: true, content: '' });
    await fs.truncate(target, MAX_CONTENT_BYTES + 1);
    expect((await request('/content', 'large.txt')).status).toBe(413);
    expect((await request('/content', 'large.txt', { Range: 'bytes=0-9' })).status).toBe(413);
    const video = await write('computer-use/run.mp4', '');
    await fs.truncate(video, MAX_CONTENT_BYTES + 10);
    expect((await request('/content', 'computer-use/run.mp4')).status).toBe(413);
    const ranged = await request('/content', 'computer-use/run.mp4', { Range: 'bytes=5-' });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(`bytes 5-${MAX_CONTENT_BYTES + 4}/${MAX_CONTENT_BYTES + 10}`);
    expect((await ranged.arrayBuffer()).byteLength).toBe(MAX_CONTENT_BYTES);
    await fs.truncate(video, MAX_RANGED_VIDEO_BYTES + 1);
    expect((await request('/content', 'computer-use/run.mp4', { Range: 'bytes=0-9' })).status).toBe(413);
    expect(apiContracts.http.map((entry) => entry.id)).toEqual([
      'artifacts.list',
      'artifacts.preview',
      'artifacts.content',
      'artifacts.move',
      'artifacts.actions',
      'artifacts.reveal',
      'artifacts.share',
    ]);
  });
});

describe('host artifacts shelf', () => {
  const failure = (code: string) => Object.assign(new Error(code), { code });
  it('lives beside session folders, is never discovered as a session, and honors only an absolute admitted path', async () => {
    expect(hostRoot).toBe(path.join(environment.PI_CODING_AGENT_DIR!, 'po-host-artifacts'));
    await files.ensureArtifactRoot(testPath, hostRoot);
    expect(await files.listArtifactSessions(testPath, environment)).toEqual(['session_1']);
    expect(files.hostArtifactRoot(testPath, { ...environment, PO_HOST_ARTIFACTS_DIR: '/mnt/shelf/' })).toBe(
      '/mnt/shelf',
    );
    expect(files.hostArtifactRoot(testPath, { ...environment, PO_HOST_ARTIFACTS_DIR: 'relative' })).toBe(hostRoot);
  });

  it('moves a session file without overwriting, and keeps the source on a name clash', async () => {
    await write('reports/plan.md', 'from session');
    expect(await files.moveArtifact(testPath, root, hostRoot, 'reports/plan.md')).toEqual({});
    expect(await fs.readFile(path.join(hostRoot, 'reports/plan.md'), 'utf8')).toBe('from session');
    await expect(fs.stat(path.join(root, 'reports/plan.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    await write('reports/plan.md', 'second');
    await expect(files.moveArtifact(testPath, root, hostRoot, 'reports/plan.md')).rejects.toMatchObject({
      status: 409,
    });
    expect(await fs.readFile(path.join(hostRoot, 'reports/plan.md'), 'utf8')).toBe('from session');
    expect(await fs.readFile(path.join(root, 'reports/plan.md'), 'utf8')).toBe('second');
  });

  it('copies across mounts (EXDEV), refuses a clash there too, and leaves no temp files', async () => {
    await write('video.bin', new Uint8Array(3 * 1024 * 1024).fill(7));
    vi.spyOn(fs, 'link').mockRejectedValueOnce(failure('EXDEV'));
    expect(await files.moveArtifact(testPath, root, hostRoot, 'video.bin')).toEqual({});
    expect((await fs.readFile(path.join(hostRoot, 'video.bin'))).equals(Buffer.alloc(3 * 1024 * 1024, 7))).toBe(true);
    await expect(fs.stat(path.join(root, 'video.bin'))).rejects.toMatchObject({ code: 'ENOENT' });

    await write('video.bin', 'newer');
    vi.spyOn(fs, 'link').mockRejectedValueOnce(failure('EXDEV'));
    await expect(files.moveArtifact(testPath, root, hostRoot, 'video.bin')).rejects.toMatchObject({ status: 409 });
    expect(await fs.readFile(path.join(root, 'video.bin'), 'utf8')).toBe('newer');
    expect((await fs.readdir(hostRoot)).sort()).toEqual(['video.bin']);
  });

  it('reports a partial move when the session copy cannot be removed', async () => {
    await write('notes.md', 'kept twice');
    vi.spyOn(fs, 'unlink').mockRejectedValueOnce(
      Object.assign(new Error(`EBUSY: resource busy, unlink '${root}/notes.md'`), { code: 'EBUSY' }),
    );
    const result = await files.moveArtifact(testPath, root, hostRoot, 'notes.md');
    // The reason reaches the browser, so it must not carry the local path.
    expect(result.partial).toBe('The session copy could not be removed (EBUSY), so it was kept.');
    expect(await fs.readFile(path.join(hostRoot, 'notes.md'), 'utf8')).toBe('kept twice');
    expect(await fs.readFile(path.join(root, 'notes.md'), 'utf8')).toBe('kept twice');
  });

  it('refuses traversal, symlinks and private workflow files without touching the shelf', async () => {
    await write('real.md', 'real');
    await fs.symlink(path.join(root, 'real.md'), path.join(root, 'link.md'));
    await write('workflow/run.md', 'private');
    for (const requested of ['../escape.md', '/etc/passwd', 'link.md', 'workflow/run.md'])
      await expect(files.moveArtifact(testPath, root, hostRoot, requested)).rejects.toBeInstanceOf(ArtifactAccessError);
    expect(await fs.readdir(hostRoot).catch(() => [])).toEqual([]);
  });

  it('moves through the session API and advertises both folders to the agent', async () => {
    await write('deliverable.md', 'ship it');
    const storage = createArtifactStorage(testPath, environment);
    const start = (space?: PoSpaceService) =>
      createArtifactApi(testPath, storage, () => space).start({
        sessionId: 'session_1',
        environment,
      } as unknown as PoApiContext);
    const post = (api: ReturnType<typeof start>, body: unknown) =>
      api.fetch(
        new Request('http://po.test/move', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }) as unknown as Parameters<typeof api.fetch>[0],
      );
    // Without po-space there is nowhere to move to, and the file stays.
    expect((await post(start(), { path: 'deliverable.md' })).status).toBe(503);
    expect(await fs.readFile(path.join(root, 'deliverable.md'), 'utf8')).toBe('ship it');
    const api = start(spaceStub());
    expect((await post(api, {})).status).toBe(400);
    expect(await (await post(api, { path: 'deliverable.md' })).json()).toEqual({
      path: 'deliverable.md',
      reference: '@space:personal/deliverable.md',
    });
    await write('deliverable.md', 'again');
    expect((await post(api, { path: 'deliverable.md' })).status).toBe(409);
    // po-space throws from its own copy of this module after a reload; the clash must still read as one.
    class Reloaded extends Error {
      override readonly name = 'ArtifactAccessError';
      readonly status = 409;
    }
    const reloaded = start({ ...spaceStub(), moveIn: () => Promise.reject(new Reloaded('Taken.')) });
    expect((await post(reloaded, { path: 'deliverable.md' })).status).toBe(409);
    // The plain list names the move targets, so a refresh after a move keeps the move offered.
    const listed = (await (await api.fetch(new Request('http://po.test/') as never)).json()) as ArtifactSnapshot;
    expect(listed.spaces).toEqual([{ id: 'personal', label: 'Personal' }]);
    const plain = (await (await start().fetch(new Request('http://po.test/') as never)).json()) as ArtifactSnapshot;
    expect(plain.spaces).toBeUndefined();

    const runtime = createArtifactSession(testPath, pluginContext(), storage);
    const bare = (await runtime.beforeAgentStart.handle({ systemPrompt: 'Prior' }, runtimeContext())) as {
      systemPrompt: string;
    };
    expect(bare.systemPrompt).not.toContain('Space folders');
    const scope = await bindSpace(runtime);
    const patch = await runtime.beforeAgentStart.handle({ systemPrompt: 'Prior' }, runtimeContext());
    const prompt = (patch as { systemPrompt: string }).systemPrompt;
    expect(prompt).toContain(`- Personal (\`@space:personal/<path>\`): ${hostRoot}`);
    expect(prompt).toContain('`@artifact:host/<path>`');
    expect(await runtime.beforeAgentStart.handle({ systemPrompt: prompt }, runtimeContext())).toEqual({
      systemPrompt: prompt,
    });
    await scope.dispose();
    await runtime.onDispose();
  });
});

describe('artifact writes', () => {
  it('copies binary views before awaiting and compares exact bytes even for invalid UTF-8', async () => {
    const target = path.join(root, 'data.bin');
    const bytes = new Uint8Array([1, 0, 255, 2]).subarray(1, 3);
    const creating = files.createArtifactText(testPath, root, 'data.bin', bytes);
    bytes[1] = 254;
    await creating;
    expect(Array.from(await fs.readFile(target))).toEqual([0, 255]);
    await fs.utimes(target, 1, 1);
    await files.writeArtifactText(testPath, root, 'data.bin', new Uint8Array([0, 255]));
    expect((await fs.stat(target)).mtimeMs).toBe(1000);
    const writing = files.writeArtifactText(testPath, root, 'data.bin', bytes);
    bytes.fill(0);
    await writing;
    expect(Array.from(await fs.readFile(target))).toEqual([0, 254]);
  });

  it('publishes nested text privately, keeps identical files untouched and leaves no temp files', async () => {
    await fs.rm(root, { recursive: true });
    await files.writeArtifactText(testPath, root, 'compaction/epoch-1/summary.md', 'first');
    const target = path.join(root, 'compaction/epoch-1/summary.md');
    expect(await fs.readFile(target, 'utf8')).toBe('first');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(target))).mode & 0o777).toBe(0o700);
    await fs.utimes(target, 1, 1);
    await files.writeArtifactText(testPath, root, 'compaction/epoch-1/summary.md', 'first');
    expect((await fs.stat(target)).mtimeMs).toBe(1000);
    await files.writeArtifactText(testPath, root, 'compaction/epoch-1/summary.md', 'second');
    expect(await fs.readFile(target, 'utf8')).toBe('second');
    expect(await fs.readdir(path.dirname(target))).toEqual(['summary.md']);
  });

  it('refuses traversal and symlinked folders without writing outside the session', async () => {
    const outside = path.join(home, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(root, 'compaction'));
    await expect(files.writeArtifactText(testPath, root, '../escape.md', 'x')).rejects.toMatchObject({ status: 400 });
    await expect(files.writeArtifactText(testPath, root, 'compaction/summary.md', 'x')).rejects.toMatchObject({
      status: 403,
    });
    await expect(files.removeArtifact(testPath, root, 'compaction/summary.md')).rejects.toMatchObject({ status: 403 });
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('removes one file or empty folder and never deletes recursively', async () => {
    await write('compaction/epoch-2/summary.md', 'old');
    await write('compaction/epoch-2/notes.md', 'mine');
    await fs.symlink(path.join(root, 'compaction/epoch-2/notes.md'), path.join(root, 'link.md'));
    await expect(files.removeArtifact(testPath, root, 'compaction/missing/summary.md')).resolves.toBe(true);
    await expect(files.removeArtifact(testPath, root, 'compaction/epoch-2/summary.md')).resolves.toBe(true);
    await expect(files.removeArtifact(testPath, root, 'compaction/epoch-2')).resolves.toBe(false);
    expect(await fs.readdir(path.join(root, 'compaction/epoch-2'))).toEqual(['notes.md']);
    await expect(files.removeArtifact(testPath, root, 'link.md')).rejects.toMatchObject({ status: 403 });
    await files.removeArtifact(testPath, root, 'compaction/epoch-2/notes.md');
    await expect(files.removeArtifact(testPath, root, 'compaction/epoch-2')).resolves.toBe(true);
    expect(await fs.readdir(path.join(root, 'compaction'))).toEqual([]);
  });
});

describe('session temporary files and managed workflow output', () => {
  it('uses only the host temporary root for text, binary ranges and listing', async () => {
    const temporaryRoot = path.join(home, 'temp', 'session_1');
    await files.ensureArtifactRoot(testPath, temporaryRoot);
    await fs.mkdir(path.join(temporaryRoot, 'images'));
    await fs.writeFile(path.join(temporaryRoot, 'notes.md'), '![image](images/shot.png)');
    await fs.writeFile(path.join(temporaryRoot, 'images/shot.png'), new Uint8Array([137, 80, 78, 71, 0, 13, 10]));
    await fs.writeFile(path.join(home, 'secret.txt'), 'not public');
    const app = createArtifactsApi(testPath, root, { temporaryRoot });
    const list = (await (await app.request('/?scope=temporary')).json()) as ArtifactSnapshot;
    expect(list.temporaryRoot).toBe(temporaryRoot);
    expect(list.items.map((item: { path: string }) => item.path).sort()).toEqual(['images/shot.png', 'notes.md']);
    const preview = (await (await app.request('/preview?scope=temporary&path=notes.md')).json()) as ArtifactPreview;
    expect(preview.content).toBe('![image](images/shot.png)');
    const media = await app.request('/content?scope=temporary&path=images/shot.png', {
      headers: { Range: 'bytes=1-3' },
    });
    expect(media.status).toBe(206);
    expect(Array.from(new Uint8Array(await media.arrayBuffer()))).toEqual([80, 78, 71]);
    expect(media.headers.get('cache-control')).toBe('no-store');
    expect((await app.request('/preview?scope=temporary&path=..%2Fsecret.txt')).status).toBe(400);
    expect((await app.request('/preview?scope=temporary&path=%2Fetc%2Fpasswd')).status).toBe(400);
    expect((await app.request('/?scope=%2Ftmp')).status).toBe(400);
    expect((await createArtifactsApi(testPath, root).request('/?scope=temporary')).status).toBe(503);
    await fs.rm(temporaryRoot, { recursive: true });
    expect(await (await app.request('/?scope=temporary')).json()).toMatchObject({ items: [] });
    expect((await app.request('/content?scope=temporary&path=notes.md')).status).toBe(404);
  });

  it('keeps temporary scopes isolated and rejects symlinks while retaining files across API close', async () => {
    const temporaryRoot = path.join(home, 'temp', 'session_1');
    const sibling = path.join(home, 'temp', 'session_2');
    await files.ensureArtifactRoot(testPath, temporaryRoot);
    await files.ensureArtifactRoot(testPath, sibling);
    await fs.writeFile(path.join(temporaryRoot, 'own.txt'), 'mine');
    await fs.writeFile(path.join(sibling, 'other.txt'), 'other');
    await fs.symlink(path.join(sibling, 'other.txt'), path.join(temporaryRoot, 'link.txt'));
    const handler = createArtifactApi(testPath).start({
      scope: 'session',
      sessionId: 'session_1',
      environment: { ...environment, PO_SESSION_TEMP_DIR: temporaryRoot },
      onNotice: vi.fn(),
    } satisfies PoApiContext);
    const response = await handler.fetch(
      new Request('http://po.test/preview?scope=temporary&path=link.txt') as unknown as Parameters<
        typeof handler.fetch
      >[0],
    );
    expect(response.status).toBe(403);
    const traversal = await handler.fetch(
      new Request('http://po.test/content?scope=temporary&path=..%2Fsession_2%2Fother.txt') as unknown as Parameters<
        typeof handler.fetch
      >[0],
    );
    expect(traversal.status).toBe(400);
    handler.close();
    expect(await fs.readFile(path.join(temporaryRoot, 'own.txt'), 'utf8')).toBe('mine');
  });

  it('fails closed for workflow records in listings and direct reads, including after provider disposal', async () => {
    await write('workflow/workspaces/repo/completed/run/run.json', '{"env":{"TOKEN":"secret"}}');
    await write('workflow/workspaces/repo/completed/run/recovery-claim.json', '{"claimId":"private"}');
    await write('workflow/workspaces/repo/completed/run/report.md', 'public output');
    const storage = createArtifactStorage(testPath, environment);
    const app = createArtifactsApi(testPath, root, { workflowVisible: storage.workflowVisible });
    expect(await (await app.request('/')).json()).toMatchObject({ items: [] });
    const report = 'workflow/workspaces/repo/completed/run/report.md';
    expect((await app.request(`/content?path=${report}`)).status).toBe(403);
    const unregister = storage.registerWorkflowVisibility(
      (relative, kind) => kind === 'directory' || relative.endsWith('/report.md'),
    );
    expect(((await (await app.request('/')).json()) as ArtifactSnapshot).items.map((item) => item.path)).toEqual([
      report,
    ]);
    expect(await (await app.request(`/content?path=${report}`)).text()).toBe('public output');
    for (const name of ['run.json', 'recovery-claim.json']) {
      expect((await app.request(`/preview?path=workflow/workspaces/repo/completed/run/${name}`)).status).toBe(403);
      expect((await app.request(`/content?path=workflow/workspaces/repo/completed/run/${name}`)).status).toBe(403);
    }
    unregister();
    expect((await app.request(`/content?path=${report}`)).status).toBe(403);
    expect(await (await app.request('/')).json()).toMatchObject({ items: [] });
    expect(await fs.readFile(path.join(root, 'workflow/workspaces/repo/completed/run/run.json'), 'utf8')).toContain(
      'secret',
    );
  });

  it('mounts the generated plugin once in a standalone session and keeps concurrent workflow owners independent', async () => {
    const notices = vi.fn();
    const mountedApi = vi.fn();
    const standalone = await PoServerScope.open('host');
    try {
      // A host level that never installed the package: the session builds the host root itself.
      const alone = await mountPlugin(
        'session',
        { onNotice: notices },
        { parent: standalone, registerApi: mountedApi },
      );
      expect(mountedApi).toHaveBeenCalledOnce();
      expect(alone.resolve(ARTIFACTS_CONTRACT)).toBeUndefined();
      await alone.uninstall([serverPlugin.name]);
    } finally {
      await standalone.dispose();
    }
    const host = await mountPlugin('host', { onNotice: notices });
    try {
      const scope = await mountPlugin('session', { onNotice: notices }, { parent: host });
      const storage = scope.resolve(ARTIFACTS_CONTRACT);
      expect(storage).toBeDefined();
      const policy = (relative: string, kind: 'file' | 'directory') =>
        kind === 'directory' || relative.endsWith('/report.md');
      const releaseFirst = storage!.registerWorkflowVisibility(policy);
      const releaseSecond = storage!.registerWorkflowVisibility(policy);
      expect(storage!.workflowVisible('run/report.md', 'file')).toBe(true);
      releaseFirst();
      expect(storage!.workflowVisible('run/report.md', 'file')).toBe(true);
      releaseSecond();
      expect(storage!.workflowVisible('run/report.md', 'file')).toBe(false);
      expect(storage!.workflowVisible('run/run.json', 'file')).toBe(false);
      await scope.uninstall([serverPlugin.name]);
      expect(notices).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('publishes the storage to a session whose host level built the shared root', async () => {
    const global = await mountPlugin('host', {});
    try {
      const session = await mountPlugin('session', {}, { parent: global });
      expect(session.resolve(ARTIFACTS_CONTRACT)).toBeDefined();
      expect(session.resolve(ARTIFACTS_CONTRACT)).toBe(global.resolve(ARTIFACTS_CONTRACT));
      expect(await session.resolve(ARTIFACTS_CONTRACT)!.rootForSession('session_1', environment)).toBe(root);
    } finally {
      await global.dispose();
    }
  });
  it('serves a parent the artifacts of the sessions its host says it started, through the generated plugin', async () => {
    const child = files.artifactRoot(testPath, 'child_1', environment);
    const stranger = files.artifactRoot(testPath, 'session_2', environment);
    await files.ensureArtifactRoot(testPath, child);
    await files.ensureArtifactRoot(testPath, stranger);
    await fs.writeFile(path.join(child, 'post.md'), '# Post');
    await fs.writeFile(path.join(stranger, 'secret.md'), 'secret');
    const apis: PoApi[] = [];
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    // Only the host mount lists sessions; the session reads them through the shared storage.
    const global = await mountPlugin('host', {
      sessionService: {
        scopes: () => [
          { sessionId: 'child_1', name: 'Blog Post', parentSessionId: 'session_1', cwd: home, environment },
          { sessionId: 'session_2', name: 'Stranger', cwd: home, environment },
        ],
      },
    });
    try {
      await mountPlugin('session', {}, { parent: global, registerApi: (api) => apis.push(api), tracer });
      const api = apis.find((candidate) => candidate.basePath === 'artifacts')!;
      const read = (sessionId: string, route: string) => {
        const handler = api.start({
          scope: 'session',
          sessionId,
          workspaceId: 'w',
          environment,
          onNotice: vi.fn(),
        } satisfies PoApiContext);
        return handler.fetch(new Request(`http://po.test${route}`) as unknown as Parameters<typeof handler.fetch>[0]);
      };
      expect(await (await read('session_1', '/?scope=linked')).json()).toEqual({
        items: [expect.objectContaining({ path: 'child_1/post.md', name: 'post.md' })],
        linked: [{ id: 'child_1', name: 'Blog Post' }],
      });
      expect(await (await read('session_1', '/preview?scope=linked&path=child_1/post.md')).json()).toMatchObject({
        path: 'child_1/post.md',
        content: '# Post',
      });
      // A session the parent did not start, and a session asking as someone else's parent.
      const hidden = await read('session_1', '/content?scope=linked&path=session_2/secret.md');
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: 'The artifact no longer exists.' });
      expect(await (await read('session_2', '/?scope=linked')).json()).toEqual({ items: [], linked: [] });
      const denied = await read('session_2', '/content?scope=linked&path=child_1/post.md');
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ error: 'The artifact no longer exists.' });
      const records = spans.filter(({ name }) => name.startsWith('po_artifact.'));
      expect(records.map(({ name, attributes }) => [name, Object.fromEntries(attributes)])).toEqual([
        ['po_artifact.preview', { 'http.response.status_code': 200 }],
        ['po_artifact.content', { 'http.response.status_code': 404 }],
        ['po_artifact.content', { 'http.response.status_code': 404 }],
      ]);
      expect(
        JSON.stringify(
          records.map(({ name, attributes, status }) => [name, [...attributes], status]),
          (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
        ),
      ).not.toMatch(/child_1|session_2|secret\.md|post\.md|# Post/);
    } finally {
      await global.dispose();
    }
  });
  it('honors each owner admitted environment rather than the capability default home', async () => {
    const storage = createArtifactStorage(testPath, environment);
    const otherEnvironment = { HOME: home, PO_HOME: path.join(home, 'other-po') };
    const otherRoot = await storage.rootForSession('session_2', otherEnvironment);
    expect(otherRoot).toBe(path.join(home, 'other-po/agent/po-artifacts/session_2'));
    expect(await storage.sessions(otherEnvironment)).toEqual(['session_2']);
    expect(await storage.sessions()).toEqual(['session_1']);
  });

  it('discovers persisted artifact owners without admitting invalid names or symlinked owners', async () => {
    const storage = createArtifactStorage(testPath, environment);
    expect(await storage.rootForSession('session_2')).toBe(files.artifactRoot(testPath, 'session_2', environment));
    await fs.mkdir(path.join(path.dirname(root), 'invalid.name'));
    await fs.symlink(root, path.join(path.dirname(root), 'symlink_owner'));
    expect([...(await storage.sessions())].sort()).toEqual(['session_1', 'session_2']);
    await expect(storage.rootForSession('../escape')).rejects.toMatchObject({ status: 400 });
  });

  it('recognizes only bounded temporary file links from trusted metadata', () => {
    expect(temporaryFileReference('/tmp/session_1/images/a.png', '/tmp/session_1')).toBe('images/a.png');
    expect(temporaryFileReference('temporary:notes.md', undefined)).toBe('notes.md');
    for (const reference of [
      '/tmp/session_10/secret',
      '/tmp/session_1/../session_2/secret',
      '/tmp/session_1/',
      'temporary:/etc/passwd',
      'temporary:../private',
      'temporary:a\\\\b',
    ])
      expect(temporaryFileReference(reference, '/tmp/session_1')).toBeUndefined();
  });
});

describe('artifact channel ownership', () => {
  it('seeds from durable files, accepts live updates and releases session subscriptions', async () => {
    await write('resume.md', 'persisted');
    await fs.symlink('resume.md', path.join(root, 'resume-link.md'));
    const publish = vi.fn();
    const unsubscribe = vi.fn();
    let listener!: (value: unknown) => void;
    const host = {
      directEvents: {
        subscribe: vi.fn((_type, _id, callback) => {
          listener = callback;
          return unsubscribe;
        }),
      },
      publish,
    } as unknown as PoHubChannelHost;
    const channel = createArtifactsChannel(testPath, { root: createArtifactStorage(testPath, environment) }).start(
      host,
    );
    const scope: PoHubSessionScope = { sessionId: 'session_1', cwd: home, environment };
    channel.sessionAdded?.(scope);
    expect(channel.payloadFor(scope)).toBeUndefined();
    expect(host.directEvents.subscribe).not.toHaveBeenCalled();
    channel.viewerChanged!(scope, true);
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(channel.payloadFor(scope)).toMatchObject({
      items: [expect.objectContaining({ path: 'resume-link.md' }), expect.objectContaining({ path: 'resume.md' })],
    });
    listener({ items: [] });
    expect(channel.payloadFor(scope)).toEqual({ items: [] });
    listener({ items: [{ path: 3 }] });
    expect(channel.payloadFor(scope)).toEqual({ items: [] });
    channel.sessionRemoved!('session_1');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(channel.payloadFor(scope)).toBeUndefined();
    channel.close();
  });
});

describe('guarded registered artifact download opener', () => {
  it('pins identity and exposes a bounded cancellable stream above the ordinary sharing cap', async () => {
    const target = await write('App.ipa', '');
    await fs.truncate(target, 26 * 1024 * 1024);
    const opened = await files.openArtifactDownload(testPath, root, 'App.ipa');
    expect(opened.size).toBe(26 * 1024 * 1024);
    const check = await files.openArtifactDownload(testPath, root, 'App.ipa');
    expect(check.identity).toBe(opened.identity);
    await check.close();
    await fs.appendFile(target, 'not in bounded stream');
    const reader = opened.stream().getReader();
    let bytes = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      expect(next.value.byteLength).toBeLessThan(1024 * 1024);
      bytes += next.value.byteLength;
    }
    expect(bytes).toBe(26 * 1024 * 1024);
    const changed = await files.openArtifactDownload(testPath, root, 'App.ipa');
    expect(changed.identity).not.toBe(opened.identity);
    await changed.stream().cancel();
  });

  it('retains containment, symlink, private workflow and missing-file refusals', async () => {
    await write('App.ipa', 'file');
    await fs.symlink(path.join(root, 'App.ipa'), path.join(root, 'link.ipa'));
    for (const requested of ['../App.ipa', '/App.ipa', 'link.ipa', 'gone.ipa', 'workflow/private.ipa'])
      await expect(files.openArtifactDownload(testPath, root, requested)).rejects.toThrow();
    await write('empty.ipa', '');
    const empty = await files.openArtifactDownload(testPath, root, 'empty.ipa');
    expect((await empty.stream().getReader().read()).done).toBe(true);
  });
});

describe('session temporary trimming', () => {
  const now = Date.UTC(2026, 0, 10);
  const day = 24 * 60 * 60 * 1000;
  let temp: string;
  beforeEach(async () => {
    temp = path.join(home, `po-${'a'.repeat(24)}`, 'sessions', 'session_1');
    await fs.mkdir(temp, { recursive: true });
  });
  async function put(relative: string, modifiedAt: number, base = temp) {
    const target = path.join(base, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, relative);
    await fs.utimes(target, modifiedAt / 1000, modifiedAt / 1000);
  }
  async function remaining(base = temp) {
    return (await fs.readdir(base, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.relative(base, path.join(entry.parentPath, entry.name)))
      .sort();
  }

  it('keeps the 50 most recently modified files across folders and extensions', async () => {
    for (let index = 0; index < 60; index += 1)
      await put(index % 2 ? `notes-${index}.md` : `images/image-${index}.png`, now - index * 1000);
    expect(await files.trimTemporaryFiles(testPath, temp, 'session_1', { now })).toBe(10);
    const left = await remaining();
    expect(left).toHaveLength(50);
    expect(left).not.toContain('notes-59.md');
    expect(left).toContain('images/image-48.png');
  });

  it('drops files past the newest 20 only once idle a day, ranked by last-modified time', async () => {
    for (let index = 0; index < 25; index += 1) await put(`young-${index}.txt`, now - day / 2 - index);
    for (let index = 0; index < 10; index += 1) await put(`old-${index}.txt`, now - day - 1000 - index);
    // Created first but modified last: an update keeps a file, whatever its creation time.
    await put('touched.txt', now - 3 * day);
    await fs.utimes(path.join(temp, 'touched.txt'), now / 1000, now / 1000);
    expect(await files.trimTemporaryFiles(testPath, temp, 'session_1', { now })).toBe(10);
    const left = await remaining();
    expect(left).toHaveLength(26);
    expect(left).toEqual(expect.arrayContaining(['touched.txt', 'young-24.txt']));
    expect(left.filter((name) => name.startsWith('old-'))).toEqual([]);
    // Inside the newest 20 even an idle file stays.
    expect(await files.trimTemporaryFiles(testPath, temp, 'session_1', { now: now + day, keep: 26 })).toBe(0);
  });

  it('keeps the highest codemode script so script numbers are never reused', async () => {
    await put('codemode/exec-1.ts', now - day);
    await put('codemode/exec-2.ts', now - day);
    await put('codemode/exec-3.ts', now - 2 * day);
    for (let index = 0; index < 60; index += 1) await put(`codemode/exec-log-${index}.log`, now - index);
    await files.trimTemporaryFiles(testPath, temp, 'session_1', { now });
    const left = await remaining();
    expect(left).toHaveLength(50);
    expect(left).toContain(path.join('codemode', 'exec-3.ts'));
    expect(left).not.toContain(path.join('codemode', 'exec-2.ts'));
  });

  it('skips po-runner, never follows symlinks, and removes old empty folders but never the root', async () => {
    const outside = path.join(home, 'outside');
    await put('kept.txt', now - 2 * day, outside);
    await fs.symlink(outside, path.join(temp, 'linked'));
    await put('po-runner/session_1/runs/run.json', now - 2 * day);
    await put('a/b/old.txt', now - 2 * day);
    for (const folder of ['a/b', 'a'])
      await fs.utimes(path.join(temp, folder), (now - 2 * day) / 1000, (now - 2 * day) / 1000);
    await put('fresh/new.txt', now);
    expect(await files.trimTemporaryFiles(testPath, temp, 'session_1', { now, keep: 0, max: 0 })).toBe(2);
    expect(await remaining()).toEqual(['linked', path.join('po-runner', 'session_1', 'runs', 'run.json')]);
    await expect(fs.stat(path.join(temp, 'a'))).rejects.toThrow();
    expect((await fs.stat(path.join(temp, 'fresh'))).isDirectory()).toBe(true);
    expect(await remaining(outside)).toEqual(['kept.txt']);
  });

  it('removes nothing from a root that is not a real session temp folder', async () => {
    const elsewhere = path.join(home, 'elsewhere');
    await put('old.txt', now - 2 * day, elsewhere);
    const linked = path.join(home, `po-${'b'.repeat(24)}`, 'sessions', 'session_2');
    await fs.mkdir(path.dirname(linked), { recursive: true });
    await fs.symlink(elsewhere, linked);
    const options = { now, keep: 0, max: 0 };
    expect(await files.trimTemporaryFiles(testPath, linked, 'session_2', options)).toBe(0);
    expect(await files.trimTemporaryFiles(testPath, elsewhere, 'elsewhere', options)).toBe(0);
    expect(await files.trimTemporaryFiles(testPath, `${temp}/`, 'session_1', options)).toBe(0);
    expect(await files.trimTemporaryFiles(testPath, temp, 'session_2', options)).toBe(0);
    expect(await files.trimTemporaryFiles(testPath, path.join(path.dirname(temp), 'gone'), 'gone', options)).toBe(0);
    expect(await remaining(elsewhere)).toEqual(['old.txt']);
  });

  it('trims when the agent settles, at most once per interval, and republishes only after removing files', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    environment.PO_SESSION_TEMP_DIR = temp;
    const trim = vi.spyOn(rawFiles, 'trimTemporaryFiles').mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    const publish = vi.fn();
    const runtime = viewedSession(pluginContext(publish));
    const context = runtimeContext();
    await runtime.activities[0]!.start(context);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    const settledAt = Date.now();
    await runtime.agentSettled.handle({}, context);
    await runtime.agentSettled.handle({}, context);
    expect(trim).toHaveBeenCalledExactlyOnceWith(
      testPath,
      temp,
      'session_1',
      expect.objectContaining({ now: settledAt }),
    );
    await vi.advanceTimersByTimeAsync(TEMP_TRIM_INTERVAL_MS - 1);
    await runtime.agentSettled.handle({}, context);
    expect(trim).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await runtime.agentSettled.handle({}, context);
    expect(trim).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    await runtime.onDispose();
  });

  it('createArtifactText publishes exclusively via linkNoClobber across concurrent writers without overwriting winner bytes', async () => {
    const targetRoot = path.join(home, 'exclusive-create');
    await files.ensureArtifactRoot(testPath, targetRoot);
    const results = await Promise.allSettled([
      files.createArtifactText(testPath, targetRoot, 'boards/map.canvas.json', '{"winner":"first"}'),
      files.createArtifactText(testPath, targetRoot, 'boards/map.canvas.json', '{"winner":"second"}'),
    ]);
    const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
    const rejected = results.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ status: 409 });
    const stored = await fs.readFile(path.join(targetRoot, 'boards/map.canvas.json'), 'utf8');
    expect(['{"winner":"first"}', '{"winner":"second"}']).toContain(stored);
  });

  it('createArtifactText with createRoot: false refuses missing root without creating it, maps hard-link EPERM/ENOTSUP/EOPNOTSUPP to 503, keeps open/mkdir EPERM at 403, and preserves moveArtifact ENOTSUP fallback', async () => {
    const missingRoot = path.join(home, 'missing-confined-root');
    await expect(
      files.createArtifactText(testPath, missingRoot, 'a.txt', 'hello', undefined, { createRoot: false }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(fs.stat(missingRoot)).rejects.toThrow();

    const realRoot = path.join(home, 'confined-root');
    await fs.mkdir(realRoot, { recursive: true });

    // Hard-link EPERM/ENOTSUP/EOPNOTSUPP -> 503 when createRoot: false
    for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP'] as const) {
      const linkSpy = vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error(`link ${code}`), { code }));
      await expect(
        files.createArtifactText(testPath, realRoot, `sub/${code.toLowerCase()}.txt`, 'x', undefined, {
          mode: 0o644,
          dirMode: 0o755,
          createRoot: false,
        }),
      ).rejects.toMatchObject({ status: 503 });
      linkSpy.mockRestore();
    }

    // open/mkdir EPERM stays 403
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockRejectedValueOnce(Object.assign(new Error('open EPERM'), { code: 'EPERM' }));
    await expect(
      files.createArtifactText(testPath, realRoot, 'blocked.txt', 'x', undefined, { createRoot: false }),
    ).rejects.toMatchObject({ status: 403 });
    openSpy.mockRestore();

    // moveArtifact copy fallback on ENOTSUP stays intact
    const moveSource = path.join(home, 'move-source');
    const moveTarget = path.join(home, 'move-target');
    await files.writeArtifactText(testPath, moveSource, 'report.md', '# moved');
    const moveLinkSpy = vi
      .spyOn(fs, 'link')
      .mockRejectedValueOnce(Object.assign(new Error('link ENOTSUP'), { code: 'ENOTSUP' }));
    const moved = await files.moveArtifact(testPath, moveSource, moveTarget, 'report.md');
    moveLinkSpy.mockRestore();
    expect(moved).toEqual({});
    expect(await fs.readFile(path.join(moveTarget, 'report.md'), 'utf8')).toBe('# moved');
  });
});

it('uses native Windows roots for admitted and derived artifact directories', () => {
  const win = Path.make({ ...testPath, ...path.win32 });
  const agent = 'C:\\Home\\agent';
  const expected = path.win32.join(agent, 'po-artifacts', 'session_1');
  expect(files.artifactRoot(win, 'session_1', { PI_CODING_AGENT_DIR: agent }, 'C:\\Home')).toBe(expected);
  expect(files.artifactRoot(win, 'session_1', { PO_SESSION_ARTIFACT_DIR: expected })).toBe(expected);
  expect(() => files.artifactRoot(win, 'session_1', { PO_SESSION_ARTIFACT_DIR: 'C:session_1' })).toThrow(
    'Invalid pinned',
  );
});
