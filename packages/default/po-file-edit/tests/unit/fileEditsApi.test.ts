import { fileMutationRunner } from '@agimon-ai/po-core/platform';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach as beforeEachApiRoutes } from 'vitest';

import { createFileEditStorage } from '../../src/services/fileEditStorage';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import fs from 'node:fs';
import asyncFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileEditPaths } from '../../src/services/fileEditPaths/sync';
import { createFileEditsPoApi, createFileEditsApi, MAX_WORKING_BYTES } from '../../src/services/fileEditsApi';
import { NodeSnapshotStoreAdapter } from '../../src/services/snapshotStore/sync';
import { TimelineStore } from '../../src/services/timelineStore/sync';
import { routes } from '../../src/types/apiRoutes';
import type { FileEditsDetailView, FileEditsErrorView, FileEditsPreviewView } from '../../src/types/fileEditsApi';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

let cwd: string;
let timeline: TimelineStore;
let snapshots: NodeSnapshotStoreAdapter;
let app: ReturnType<typeof createFileEditsApi>;

/**
 * A request for one declared route, as the app sees it after the host strips
 * the mount. The path comes from the same table the app registers from, so a
 * route cannot move on one side alone.
 */
function routeUrl(key: keyof typeof routes, query?: Readonly<Record<string, string>>): string {
  const search = new URLSearchParams(query ?? {}).toString();
  return `http://host${routes[key].path}${search === '' ? '' : `?${search}`}`;
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-api-'));
  timeline = new TimelineStore(nodeEnv);
  timeline.initialize(path.join(cwd, 'timeline.jsonl'));
  snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
  snapshots.initialize(path.join(cwd, 'blobs'));
  app = createFileEditsApi({
    storage: createFileEditStorage(nativePath, nodeEnv, undefined, {
      shell: nodeEnv,
      guardedFiles: nodePlatform.guardedFiles,
    }),
    sessionId: 's1',
    cwd,
    timeline,
    snapshots,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(cwd, { recursive: true, force: true });
});

/** Records one tool change with both sides captured, the way the tracker would. */
async function recordEdit(relative: string, before: string, after: string, at: number): Promise<string> {
  const filePath = path.join(cwd, relative);
  const beforeHash = await snapshots.put(before);
  fs.writeFileSync(filePath, after);
  const afterHash = await snapshots.put(after);
  await timeline.append({
    version: 2,
    path: filePath,
    tool: 'edit',
    at,
    origin: 'tool',
    before: beforeHash,
    after: afterHash,
  });
  return filePath;
}

describe('the file-edits session API', () => {
  it.each([undefined, {}, { PI_CODING_AGENT_DIR: '~/admitted-agent' }])(
    'uses admitted environment and home instead of process overrides (%j)',
    async (environment) => {
      const homeDirectory = path.join(cwd, 'admitted-home');
      vi.stubEnv('HOME', path.join(cwd, 'process-home'));
      vi.stubEnv('PI_CODING_AGENT_DIR', path.join(cwd, 'process-agent'));
      const admitted = new FileEditPaths(nativePath, nodeEnv, { ...environment, HOME: homeDirectory });
      const heldTimeline = new TimelineStore(nodeEnv);
      heldTimeline.initialize(await admitted.timelinePath(cwd, 's1'));
      const heldSnapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
      heldSnapshots.initialize(await admitted.snapshotsPath(cwd, 's1'));
      const filePath = path.join(cwd, 'admitted.ts');
      fs.writeFileSync(filePath, 'admitted');
      await heldTimeline.append({
        version: 2,
        path: filePath,
        tool: 'write',
        at: 10,
        origin: 'tool',
        created: true,
        after: await heldSnapshots.put('admitted'),
      });
      const handler = createFileEditsPoApi(
        createFileEditStorage(nativePath, nodeEnv, undefined, {
          shell: nodeEnv,
          guardedFiles: nodePlatform.guardedFiles,
        }),
      ).start({
        scope: 'session',
        sessionId: 's1',
        cwd,
        homeDirectory,
        onNotice: () => undefined,
        ...(environment === undefined ? {} : { environment }),
      });
      try {
        const response = await handler.fetch(new Request(routeUrl('detail', { path: filePath })));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ working: { content: 'admitted', unavailable: false } });
      } finally {
        handler.close();
      }
    },
  );

  it('answers one file’s history, each change with its own diff', async () => {
    const filePath = await recordEdit('app.ts', 'one\n', 'one\ntwo\n', 10);
    await recordEdit('app.ts', 'one\ntwo\n', 'one\ntwo\nthree\n', 20);

    const response = await app.fetch(new Request(routeUrl('detail', { path: filePath })));
    expect(response.status).toBe(200);
    const body = (await response.json()) as FileEditsDetailView;
    expect(body.relPath).toBe('app.ts');
    expect(body.versions.map((version) => version.index)).toEqual([1, 2]);
    // Each version shows what that one change did, not the whole file's story.
    expect(body.versions[0]?.additions).toBe(1);
    expect(body.versions[1]?.additions).toBe(1);
    // The cumulative view runs from the oldest baseline to what is on disk now.
    expect(body.cumulative.additions).toBe(2);
    expect(body.working.content).toBe('one\ntwo\nthree\n');
    expect(body.working.unavailable).toBe(false);
  });

  it('says why a change found by scanning has no diff', async () => {
    const filePath = path.join(cwd, 'scripted.txt');
    fs.writeFileSync(filePath, 'written by a script');
    await timeline.append({
      version: 2,
      path: filePath,
      tool: 'bash',
      at: 10,
      origin: 'scan',
      verified: true,
      after: await snapshots.put('written by a script'),
    });

    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(body.versions[0]?.hunks).toBeUndefined();
    expect(body.versions[0]?.note).toContain('no baseline');
    expect(body.cumulative.hunks).toBeUndefined();
    // The file is still readable and editable, which is the point of listing it.
    expect(body.working.content).toBe('written by a script');
  });

  it('leaves a scan nothing confirmed out of the file’s history', async () => {
    const filePath = path.join(cwd, 'touched.txt');
    fs.writeFileSync(filePath, 'untouched content');
    await timeline.append({
      version: 2,
      path: filePath,
      tool: 'bash',
      at: 10,
      origin: 'scan',
      after: await snapshots.put('untouched content'),
    });

    const response = await app.fetch(new Request(routeUrl('detail', { path: filePath })));
    // The list already hides this row, so its history must not reintroduce it.
    // The same lookup is what authorizes these routes, so an unconfirmed touch
    // stops being a file this session will serve as one of its own changes.
    expect(response.status).toBe(404);
  });

  it('shows a written file’s whole content as the diff when it did not exist before', async () => {
    const filePath = path.join(cwd, 'fresh.ts');
    fs.writeFileSync(filePath, 'one\ntwo\nthree\n');
    await timeline.append({
      version: 2,
      path: filePath,
      tool: 'write',
      at: 10,
      origin: 'tool',
      created: true,
      after: await snapshots.put('one\ntwo\nthree\n'),
      additions: 3,
      removals: 0,
    });

    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    // A creation has an empty baseline, not a missing one, so every line arrives.
    expect(body.versions[0]?.note).toBeUndefined();
    expect(body.versions[0]?.additions).toBe(3);
    expect(body.versions[0]?.removals).toBe(0);
    expect(body.versions[0]?.hunks?.[0]?.rows.filter((row) => row.marker === '+')).toHaveLength(3);
    expect(body.cumulative.additions).toBe(3);
    expect(body.cumulative.hunks?.[0]?.rows.filter((row) => row.marker === '+')).toHaveLength(3);
  });

  it('says the previous content was missed when a tool change captured only its result', async () => {
    const filePath = path.join(cwd, 'replaced.bin');
    fs.writeFileSync(filePath, 'now readable\n');
    await timeline.append({
      version: 2,
      path: filePath,
      tool: 'write',
      at: 10,
      origin: 'tool',
      after: await snapshots.put('now readable\n'),
    });

    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    // Not a creation, so the honest answer names the side that went uncaptured.
    expect(body.versions[0]?.note).toContain('previous content');
    expect(body.versions[0]?.hunks).toBeUndefined();
  });

  it('reports a file the session deleted rather than pretending it is empty', async () => {
    const filePath = await recordEdit('gone.ts', 'content\n', 'content\n', 10);
    fs.rmSync(filePath);
    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(body.working.unavailable).toBe(true);
    expect(body.working.reason).toContain('no longer exists');
  });

  it('refuses a file this session never changed', async () => {
    fs.writeFileSync(path.join(cwd, 'secret.env'), 'TOKEN=1');
    const response = await app.fetch(new Request(routeUrl('detail', { path: path.join(cwd, 'secret.env') })));
    expect(response.status).toBe(404);
  });

  it('refuses a path that climbs out of the session, because the timeline never held it', async () => {
    const response = await app.fetch(new Request(routeUrl('detail', { path: '../../etc/passwd' })));
    expect(response.status).toBe(404);
  });

  it('previews a file the session never changed, read only', async () => {
    const filePath = path.join(cwd, 'untouched.ts');
    fs.writeFileSync(filePath, 'export const x = 1;\n');
    const response = await app.fetch(new Request(routeUrl('preview', { path: filePath })));
    expect(response.status).toBe(200);
    const body = (await response.json()) as FileEditsPreviewView;
    expect(body.relPath).toBe('untouched.ts');
    expect(body.working.content).toBe('export const x = 1;\n');
    expect(body.working.unavailable).toBe(false);
  });

  it('refuses a preview that climbs out of the working directory', async () => {
    const escaping = await app.fetch(new Request(routeUrl('preview', { path: path.join(cwd, '..', 'passwd') })));
    expect(escaping.status).toBe(403);
    const relative = await app.fetch(new Request(routeUrl('preview', { path: '../../etc/passwd' })));
    expect(relative.status).toBe(403);
  });

  it('refuses a preview through a symlink that points outside', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.env'), 'TOKEN=1');
      fs.symlinkSync(path.join(outside, 'secret.env'), path.join(cwd, 'linked.env'));
      const response = await app.fetch(new Request(routeUrl('preview', { path: path.join(cwd, 'linked.env') })));
      expect(response.status).toBe(403);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports a preview of a file that is not there rather than refusing', async () => {
    const response = await app.fetch(new Request(routeUrl('preview', { path: path.join(cwd, 'absent.ts') })));
    expect(response.status).toBe(200);
    const body = (await response.json()) as FileEditsPreviewView;
    expect(body.working.unavailable).toBe(true);
  });

  it('previews a file in a Po-owned folder such as plans, and still refuses its siblings', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-plans-'));
    try {
      const plans = path.join(home, 'plans');
      fs.mkdirSync(plans);
      fs.writeFileSync(path.join(plans, 'plan.md'), '# Plan\n');
      fs.writeFileSync(path.join(home, 'secret.env'), 'TOKEN=1');
      const withPlans = createFileEditsApi({
        storage: createFileEditStorage(nativePath, nodeEnv, undefined, {
          shell: nodeEnv,
          guardedFiles: nodePlatform.guardedFiles,
        }),
        sessionId: 's1',
        cwd,
        timeline,
        snapshots,
        readableRoots: () => [plans],
      });
      const planPath = path.join(plans, 'plan.md');
      const response = await withPlans.fetch(new Request(routeUrl('preview', { path: planPath })));
      expect(response.status).toBe(200);
      const body = (await response.json()) as FileEditsPreviewView;
      expect(body.relPath).toBe(planPath);
      expect(body.working.content).toBe('# Plan\n');
      const sibling = await withPlans.fetch(
        new Request(routeUrl('preview', { path: path.join(plans, '..', 'secret.env') })),
      );
      expect(sibling.status).toBe(403);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('serves no preview at all when the host gave it no working directory', async () => {
    const unbounded = createFileEditsApi({
      storage: createFileEditStorage(nativePath, nodeEnv, undefined, {
        shell: nodeEnv,
        guardedFiles: nodePlatform.guardedFiles,
      }),
      sessionId: 's1',
      timeline,
      snapshots,
    });
    const response = await unbounded.fetch(new Request(routeUrl('preview', { path: '/etc/passwd' })));
    expect(response.status).toBe(403);
  });

  it('writes a manual save and answers the new hash', async () => {
    const filePath = await recordEdit('app.ts', 'one\n', 'one\ntwo\n', 10);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;

    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: 'hand written\n' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('hand written\n');
  });

  it('serializes same-hash saves across API instances', async () => {
    const filePath = await recordEdit('app.ts', 'before', 'current', 10);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    const other = createFileEditsApi({
      storage: createFileEditStorage(nativePath, nodeEnv, undefined, {
        shell: nodeEnv,
        guardedFiles: nodePlatform.guardedFiles,
      }),
      sessionId: 's2',
      cwd,
      timeline,
      snapshots,
    });
    const originalRead = asyncFs.readFile.bind(asyncFs);
    let reads = 0;
    let release: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(asyncFs, 'readFile').mockImplementation(async (...args: Parameters<typeof asyncFs.readFile>) => {
      const bytes = await originalRead(...args);
      if (args[0] === filePath) {
        if (++reads === 2) release();
        await bothRead;
      }
      return bytes;
    });
    const queued = vi.spyOn(fileMutationRunner, 'forKey');
    const contents = ['first', 'second'];
    const responses = await Promise.all(
      [app, other].map(
        async (api, index) =>
          await api.fetch(
            new Request(routeUrl('save'), {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: contents[index] }),
            }),
          ),
      ),
    );
    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(queued).toHaveBeenCalledWith(await asyncFs.realpath(filePath));
    expect(queued).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(contents[responses.findIndex(({ status }) => status === 200)]);
  });

  it('refuses a parent redirect while waiting for the canonical writer queue', async () => {
    const directory = path.join(cwd, 'recorded');
    const other = path.join(cwd, 'other');
    fs.mkdirSync(directory);
    fs.mkdirSync(other);
    const filePath = await recordEdit('recorded/file.ts', 'before', 'current', 10);
    fs.writeFileSync(path.join(other, 'file.ts'), 'current');
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    const canonical = await asyncFs.realpath(filePath);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = vi.spyOn(fileMutationRunner, 'forKey');
    const blocker = fileMutationRunner.forKey(canonical)(async () => {
      await gate;
    });
    const saving = app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: 'replacement' }),
      }),
    );
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
      fs.renameSync(directory, `${directory}.held`);
      fs.symlinkSync(other, directory);
    } finally {
      release();
    }
    await blocker;
    expect((await saving).status).toBe(409);
    expect(fs.readFileSync(path.join(other, 'file.ts'), 'utf8')).toBe('current');
    expect(fs.readFileSync(path.join(`${directory}.held`, 'file.ts'), 'utf8')).toBe('current');
  });

  it('does not follow a recorded file replaced by a symlink', async () => {
    const filePath = await recordEdit('recorded.ts', 'before', 'recorded', 10);
    const secret = path.join(cwd, 'unrecorded.env');
    fs.writeFileSync(secret, 'SECRET');
    fs.unlinkSync(filePath);
    fs.symlinkSync(secret, filePath);
    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(body.working.unavailable).toBe(true);
    expect(body.working.content).not.toContain('SECRET');
  });

  it('does not follow a recorded parent directory redirected outside cwd', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-parent-'));
    try {
      fs.mkdirSync(path.join(cwd, 'recorded'));
      const filePath = await recordEdit('recorded/file.ts', 'before', 'current', 10);
      fs.writeFileSync(path.join(outside, 'file.ts'), 'SECRET');
      fs.rmSync(path.join(cwd, 'recorded'), { recursive: true });
      fs.symlinkSync(outside, path.join(cwd, 'recorded'));
      const body = (await (
        await app.fetch(new Request(routeUrl('detail', { path: filePath })))
      ).json()) as FileEditsDetailView;
      expect(body.working.unavailable).toBe(true);
      expect(body.working.content).toBe('');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not read an outside descriptor when a parent is restored between name checks', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-parent-flip-'));
    try {
      const directory = path.join(cwd, 'recorded');
      fs.mkdirSync(directory);
      const filePath = await recordEdit('recorded/file.ts', 'before', 'current', 10);
      fs.writeFileSync(path.join(outside, 'file.ts'), 'SECRET');
      const open = asyncFs.open.bind(asyncFs);
      const lstat = asyncFs.lstat.bind(asyncFs);
      let redirected = false;
      const isTarget = (file: unknown) =>
        typeof file === 'string' && file.endsWith(`${path.sep}recorded${path.sep}file.ts`);
      vi.spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
        if (isTarget(args[0])) {
          redirected = true;
          fs.rmSync(directory, { recursive: true });
          fs.symlinkSync(outside, directory);
        }
        return await open(...args);
      });
      vi.spyOn(asyncFs, 'lstat').mockImplementation(async (...args) => {
        const stats = await lstat(...args);
        if (isTarget(args[0]) && redirected) {
          fs.unlinkSync(directory);
          fs.mkdirSync(directory);
          fs.writeFileSync(filePath, 'current');
        }
        return stats;
      });
      const body = (await (
        await app.fetch(new Request(routeUrl('detail', { path: filePath })))
      ).json()) as FileEditsDetailView;
      expect(redirected).toBe(true);
      expect(body.working.unavailable).toBe(true);
      expect(body.working.content).toBe('');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('bounds a working file that grows after its size check', async () => {
    const filePath = await recordEdit('growing.ts', 'before', 'small', 10);
    const canonical = await asyncFs.realpath(filePath);
    let grew = false;
    const open = asyncFs.open.bind(asyncFs);
    vi.spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === canonical) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async () => {
          const before = await stat();
          fs.truncateSync(filePath, MAX_WORKING_BYTES * 8);
          grew = true;
          return before;
        });
      }
      return handle;
    });
    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(grew).toBe(true);
    expect(body.working.unavailable).toBe(true);
    expect(body.working.content).toBe('');
  });

  it('does not reopen a checked save path for writing', async () => {
    const filePath = await recordEdit('recorded.ts', 'before', 'current', 10);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    const target = path.join(cwd, 'unrecorded');
    fs.writeFileSync(target, 'private');
    let replaced = false;
    const redirect = () => {
      if (replaced) return;
      replaced = true;
      fs.unlinkSync(filePath);
      fs.symlinkSync(target, filePath);
    };
    const open = nodePlatform.guardedFiles.open.bind(nodePlatform.guardedFiles);
    let openCount = 0;
    vi.spyOn(nodePlatform.guardedFiles, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      openCount += 1;
      if (args[0] === filePath && openCount === 2) redirect();
      return handle;
    });
    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: 'replacement' }),
      }),
    );
    expect(response.status).toBe(409);
    expect(replaced).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('private');
  });

  it('bounds working reads before allocating oversized contents', async () => {
    const filePath = await recordEdit('large.ts', 'before', 'current', 10);
    fs.truncateSync(filePath, MAX_WORKING_BYTES * 8);
    const read = vi.spyOn(asyncFs, 'readFile');
    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(body.working.unavailable).toBe(true);
    expect(read.mock.calls.some(([file]) => file === filePath)).toBe(false);
  });

  it('refuses oversized writes without changing the recorded file', async () => {
    const filePath = await recordEdit('app.ts', 'before', 'current', 10);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          expectedHash: detail.working.hash,
          content: 'x'.repeat(MAX_WORKING_BYTES + 1),
        }),
      }),
    );
    expect(response.status).toBe(413);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('current');
  });

  it('refuses non-regular working files without blocking', async () => {
    const filePath = await recordEdit('app.ts', 'before', 'current', 10);
    fs.unlinkSync(filePath);
    fs.mkdirSync(filePath);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(detail.working.unavailable).toBe(true);
  });

  it('refuses a save whose file moved under the editor, and says what it holds now', async () => {
    const filePath = await recordEdit('app.ts', 'one\n', 'one\ntwo\n', 10);
    const detail = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    // The agent rewrites the file while the reader is still editing it.
    fs.writeFileSync(filePath, 'the agent got there first\n');

    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: 'hand written\n' }),
      }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as FileEditsErrorView;
    expect(body.error).toContain('changed since it was opened');
    expect(body.hash).toBeDefined();
    expect(body.hash).not.toBe(detail.working.hash);
    // The refusal must not have discarded what the agent wrote.
    expect(fs.readFileSync(filePath, 'utf8')).toBe('the agent got there first\n');
  });

  it('refuses a save for a file this session never changed', async () => {
    fs.writeFileSync(path.join(cwd, 'secret.env'), 'TOKEN=1');
    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path.join(cwd, 'secret.env'), expectedHash: '', content: 'TOKEN=2' }),
      }),
    );
    expect(response.status).toBe(404);
    expect(fs.readFileSync(path.join(cwd, 'secret.env'), 'utf8')).toBe('TOKEN=1');
  });

  it('deletes a file the session changed', async () => {
    const filePath = await recordEdit('app.ts', 'one\n', 'one\ntwo\n', 10);
    const response = await app.fetch(new Request(routeUrl('remove', { path: filePath }), { method: 'DELETE' }));
    expect(response.status).toBe(204);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('removes a recorded dangling symlink instead of reporting it absent', async () => {
    const filePath = await recordEdit('app.ts', 'before', 'current', 10);
    fs.unlinkSync(filePath);
    fs.symlinkSync(path.join(cwd, 'absent.ts'), filePath);
    const response = await app.fetch(new Request(routeUrl('remove', { path: filePath }), { method: 'DELETE' }));
    expect(response.status).toBe(204);
    expect(() => fs.lstatSync(filePath)).toThrow();
  });

  it('treats deleting an already absent file as done rather than failed', async () => {
    const filePath = await recordEdit('app.ts', 'one\n', 'one\n', 10);
    fs.rmSync(filePath);
    const response = await app.fetch(new Request(routeUrl('remove', { path: filePath }), { method: 'DELETE' }));
    expect(response.status).toBe(204);
  });

  it('refuses to delete a file this session never changed', async () => {
    const secret = path.join(cwd, 'secret.env');
    fs.writeFileSync(secret, 'TOKEN=1');
    const response = await app.fetch(new Request(routeUrl('remove', { path: secret }), { method: 'DELETE' }));
    expect(response.status).toBe(404);
    expect(fs.existsSync(secret)).toBe(true);
  });

  it.each([false, true])('keeps recorded outside files view-only (symlink: %s)', async (symlink) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-readonly-'));
    try {
      const target = path.join(outside, 'note.md');
      fs.writeFileSync(target, 'outside\n');
      const filePath = symlink ? path.join(cwd, 'linked.md') : target;
      if (symlink) fs.symlinkSync(target, filePath);
      await timeline.append({
        version: 2,
        path: filePath,
        tool: 'write',
        at: 10,
        origin: 'tool',
        after: await snapshots.put('outside\n'),
      });
      const detailResponse = await app.fetch(new Request(routeUrl('detail', { path: filePath })));
      expect(detailResponse.status).toBe(200);
      const detail = (await detailResponse.json()) as FileEditsDetailView;
      // Without a recorded target identity, a symlink is not a grant to its current target.
      expect(detail.working.unavailable).toBe(symlink);
      expect(detail.working.content).toBe(symlink ? '' : 'outside\n');
      const save = await app.fetch(
        new Request(routeUrl('save'), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: filePath, expectedHash: detail.working.hash, content: 'changed\n' }),
        }),
      );
      expect(save.status).toBe(403);
      const remove = await app.fetch(new Request(routeUrl('remove', { path: filePath }), { method: 'DELETE' }));
      expect(remove.status).toBe(403);
      expect(fs.readFileSync(target, 'utf8')).toBe('outside\n');
      expect(fs.existsSync(filePath)).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('says a change predating content capture has no diff, without blaming a command', async () => {
    // A version 1 record: the path and the tool, and nothing else.
    const filePath = path.join(cwd, 'legacy.ts');
    fs.writeFileSync(filePath, 'content');
    fs.writeFileSync(
      path.join(cwd, 'timeline.jsonl'),
      `${JSON.stringify({ version: 1, path: filePath, tool: 'write', at: 5 })}\n`,
    );
    const body = (await (
      await app.fetch(new Request(routeUrl('detail', { path: filePath })))
    ).json()) as FileEditsDetailView;
    expect(body.versions[0]?.note).toContain('before this session began capturing');
    expect(body.versions[0]?.note).not.toContain('command');
  });

  it.each([
    ['a body that is not JSON', 'not json'],
    ['a body naming no path', JSON.stringify({ expectedHash: '', content: 'x' })],
    ['null', 'null'],
    ['an array', '[]'],
    ['a primitive', '42'],
    ['a missing hash', JSON.stringify({ path: 'app.ts', content: 'x' })],
    ['a non-string hash', JSON.stringify({ path: 'app.ts', content: 'x', expectedHash: 1 })],
  ])('refuses %s', async (_name, body) => {
    const response = await app.fetch(
      new Request(routeUrl('save'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    );
    expect(response.status).toBe(400);
  });
});
