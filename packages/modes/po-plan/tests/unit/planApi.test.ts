import { fileMutationRunner } from '@agimon-ai/po-core/platform';
import { makeAdmittedSessionReadContext } from '@agimon-ai/po-core/server';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import asyncFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { plans as client } from '../../generated/client';
import { loadSavedSessionApi } from '../../src/exports/apiContracts';
import { createPlanApi, createPlanServerApi, MAX_PLAN_BYTES } from '../../src/services/planApi';
import { readPlanTextEffect, writeNewPlanFileEffect, overwritePlanFileEffect } from '../../src/services/planFiles';
import { PlanPointerService } from '../../src/services/planPointer';
import { routes } from '../../src/types/apiRoutes';
import {
  API_BASE_PATH,
  formatPlanStatus,
  parsePlanStatus,
  type PlanDetailView,
  type PlanPointerRecord,
} from '../../src/types/planApi';
import type { PlanPointerPort } from '../../src/types/planPointer';
const testPath = createNodePlatform().path;
const api = createPlanServerApi(testPath);

/**
 * The routes over a real plan file, because what they promise is about a file:
 * that a reader sees what is on disk, and that a save which was not looking at
 * that content is refused rather than applied.
 */

const temporaries: string[] = [];

function planFile(content: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-api-'));
  temporaries.push(directory);
  const file = path.join(directory, 'a-plan--1.md');
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/** A pointer holding one record, standing in for what write_plan left behind. */
function pointing(record: PlanPointerRecord | undefined): PlanPointerPort {
  let held = record;
  return {
    read: () => held,
    write: (_sessionId, next) => {
      held = next;
    },
    clear: () => {
      held = undefined;
    },
  };
}

function recordFor(file: string): PlanPointerRecord {
  return { path: file, title: 'a-plan', writtenAt: '2026-08-27T00:00:00.000Z', planId: '1' };
}

function hashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function save(app: ReturnType<typeof createPlanApi>, body: unknown): Promise<Response> {
  return await app.fetch(
    new Request(`http://host${routes.save.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

describe('the admitted plan API context', () => {
  it('matches live reads without an ancestor and rejects mismatched saved placement', async () => {
    const file = planFile('# Current');
    const cwd = path.dirname(file);
    const environment = { PI_CODING_AGENT_DIR: cwd };
    const files = createNodePlatform().env(cwd);
    const sessionId = 's1';
    const workspaceId = 'w';
    const controller = new AbortController();
    const readContext = makeAdmittedSessionReadContext({
      sessionId,
      workspaceId,
      record: { sessionId, workspaceId, cwd, name: 'test', createdAt: recordFor(file).writtenAt },
      signal: controller.signal,
      revision: '1',
    });
    const input = {
      readContext,
      sessionId,
      cwd,
      environment,
      homeDirectory: cwd,
      files,
      path: testPath,
      request: new Request('http://host/current'),
    };
    const live = createPlanServerApi(testPath, files).start({
      scope: 'session',
      sessionId,
      environment,
      homeDirectory: cwd,
      onNotice: () => undefined,
    });
    async function compare() {
      const saved = await loadSavedSessionApi(input);
      const response = await live.fetch(input.request);
      expect(saved.status).toBe(response.status);
      expect(await saved.json()).toEqual(await response.json());
    }
    try {
      await compare();
      await new PlanPointerService({ path: testPath, env: environment, homeDirectory: cwd }).write(
        sessionId,
        recordFor(file),
      );
      await compare();
      expect((await loadSavedSessionApi({ ...input, cwd: '/other' })).status).toBe(404);
      fs.unlinkSync(file);
      await compare();
      controller.abort();
      await expect(loadSavedSessionApi(input)).rejects.toThrow();
    } finally {
      live.close();
    }
  });
  it('only exposes the admitted session current plan while stopped', async () => {
    const file = planFile('# Saved');
    const cwd = path.dirname(file);
    const environment = { PI_CODING_AGENT_DIR: cwd };
    await new PlanPointerService({ path: testPath, env: environment, homeDirectory: cwd }).write('s1', recordFor(file));
    const files = createNodePlatform().env(cwd);
    const read = (pathname: string, method = 'GET', sessionId = 's1') =>
      loadSavedSessionApi({
        path: testPath,
        cwd,
        files,
        homeDirectory: cwd,
        environment,
        sessionId,
        request: new Request('http://host' + pathname, { method }),
      });
    expect(await (await read('/current')).json()).toMatchObject({ content: '# Saved' });
    expect((await read('/current', 'GET', 's2')).status).toBe(404);
    expect((await read('/content', 'PUT')).status).toBe(405);
    expect((await read('/decisions')).status).toBe(404);
  });
  it.each([undefined, {}, { PI_CODING_AGENT_DIR: '~/admitted-agent' }])(
    'uses the admitted environment and home instead of process overrides (%j)',
    async (environment) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-api-context-'));
      temporaries.push(directory);
      const homeDirectory = path.join(directory, 'admitted-home');
      const processDirectory = path.join(directory, 'process-agent');
      vi.stubEnv('PI_CODING_AGENT_DIR', processDirectory);
      const admittedFile = planFile('# Admitted plan\n');
      const processFile = planFile('# Process plan\n');
      await new PlanPointerService({
        path: testPath,
        env: { PI_CODING_AGENT_DIR: processDirectory },
        homeDirectory: directory,
      }).write('s1', recordFor(processFile));
      await new PlanPointerService({ path: testPath, env: environment ?? {}, homeDirectory }).write(
        's1',
        recordFor(admittedFile),
      );
      const handler = api.start({
        scope: 'session',
        sessionId: 's1',
        homeDirectory,
        onNotice: () => undefined,
        ...(environment === undefined ? {} : { environment }),
      });
      try {
        const response = await handler.fetch(new Request(`http://host${routes.current.path}`));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ path: admittedFile, content: '# Admitted plan\n' });
      } finally {
        handler.close();
      }
    },
  );
});
describe('reading the session plan', () => {
  it('answers the plan as it stands on disk, with the hash a save proves itself by', async () => {
    const file = planFile('# A plan\n\nstep one\n');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    const response = await app.fetch(new Request(`http://host${routes.current.path}`));

    expect(response.status).toBe(200);
    const detail = (await response.json()) as PlanDetailView;
    expect(detail).toMatchObject({
      path: file,
      title: 'a-plan',
      planId: '1',
      content: '# A plan\n\nstep one\n',
      unavailable: false,
    });
    expect(detail.hash).toBe(hashOf('# A plan\n\nstep one\n'));
  });

  it('reports no plan for a session that has written none', async () => {
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(undefined) });

    expect((await app.fetch(new Request(`http://host${routes.current.path}`))).status).toBe(404);
  });

  it('reports a plan whose file has gone rather than answering an empty one', async () => {
    const file = planFile('# A plan\n');
    fs.rmSync(file);
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    const detail = (await (await app.fetch(new Request(`http://host${routes.current.path}`))).json()) as PlanDetailView;

    expect(detail.unavailable).toBe(true);
    expect(detail.reason).toContain('no longer exists');
  });

  it('reports a plan past the size cap rather than carrying it', async () => {
    const file = planFile('#'.repeat(MAX_PLAN_BYTES + 1));
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    const detail = (await (await app.fetch(new Request(`http://host${routes.current.path}`))).json()) as PlanDetailView;

    expect(detail).toMatchObject({ unavailable: true, content: '' });
  });

  it('never reads a redirected plan target', async () => {
    const file = planFile('recorded');
    const secret = path.join(path.dirname(file), 'secret');
    fs.writeFileSync(secret, 'SECRET');
    fs.unlinkSync(file);
    fs.symlinkSync(secret, file);
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const detail = await (await app.fetch(new Request(`http://host${routes.current.path}`))).json();
    expect(detail).toMatchObject({ unavailable: true, content: '' });
  });

  it('bounds a plan that grows after its size check', async () => {
    const file = planFile('small');
    const open = asyncFs.open.bind(asyncFs);
    vi.spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async () => {
        const before = await stat();
        fs.truncateSync(file, MAX_PLAN_BYTES * 8);
        return before;
      });
      return handle;
    });
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const detail = await (await app.fetch(new Request(`http://host${routes.current.path}`))).json();
    expect(detail).toMatchObject({ unavailable: true, content: '' });
  });

  it('does not allocate an entire oversized plan', async () => {
    const file = planFile('small');
    fs.truncateSync(file, MAX_PLAN_BYTES * 8);
    const read = vi.spyOn(asyncFs, 'readFile');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const detail = await (await app.fetch(new Request(`http://host${routes.current.path}`))).json();
    expect(detail).toMatchObject({ unavailable: true, content: '' });
    expect(read.mock.calls.some(([name]) => name === file)).toBe(false);
  });

  it('reports no plan when the host is the hub, which serves no session', async () => {
    const file = planFile('# A plan\n');

    const response = await createPlanApi({ path: testPath, pointers: pointing(recordFor(file)) }).fetch(
      new Request(`http://host${routes.current.path}`),
    );

    expect(response.status).toBe(404);
  });
});

describe('saving the session plan', () => {
  it('writes the edit and answers the hash it now holds', async () => {
    const file = planFile('# A plan\n\nstep one\n');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    const response = await save(app, {
      expectedHash: hashOf('# A plan\n\nstep one\n'),
      content: '# A plan\n\nstep two\n',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hash: hashOf('# A plan\n\nstep two\n') });
    expect(fs.readFileSync(file, 'utf8')).toBe('# A plan\n\nstep two\n');
  });

  it('serializes same-hash saves across API instances', async () => {
    const file = planFile('current');
    const apps = [1, 2].map((id) =>
      createPlanApi({ path: testPath, sessionId: `s${id}`, pointers: pointing(recordFor(file)) }),
    );
    const originalRead = asyncFs.readFile.bind(asyncFs);
    let reads = 0;
    let release: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(asyncFs, 'readFile').mockImplementation(async (...args: Parameters<typeof asyncFs.readFile>) => {
      const bytes = await originalRead(...args);
      if (args[0] === file) {
        if (++reads === 2) release();
        await bothRead;
      }
      return bytes;
    });
    const queued = vi.spyOn(fileMutationRunner, 'forKey');
    const contents = ['first', 'second'];
    const responses = await Promise.all(
      apps.map((app, index) => save(app, { expectedHash: hashOf('current'), content: contents[index] })),
    );
    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(queued).toHaveBeenCalledWith(await asyncFs.realpath(file));
    expect(queued).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file, 'utf8')).toBe(contents[responses.findIndex(({ status }) => status === 200)]);
  });

  it('refuses a parent redirect while waiting for the canonical writer queue', async () => {
    const original = planFile('current');
    const root = path.dirname(original);
    const directory = path.join(root, 'recorded');
    const other = path.join(root, 'other');
    fs.mkdirSync(directory);
    fs.mkdirSync(other);
    const file = path.join(directory, path.basename(original));
    fs.renameSync(original, file);
    fs.writeFileSync(path.join(other, path.basename(file)), 'current');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const canonical = await asyncFs.realpath(file);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = vi.spyOn(fileMutationRunner, 'forKey');
    const blocker = fileMutationRunner.forKey(canonical)(async () => {
      await gate;
    });
    const saving = save(app, { expectedHash: hashOf('current'), content: 'replacement' });
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
      fs.renameSync(directory, `${directory}.held`);
      fs.symlinkSync(other, directory);
    } finally {
      release();
    }
    await blocker;
    expect((await saving).status).toBe(409);
    expect(fs.readFileSync(path.join(other, path.basename(file)), 'utf8')).toBe('current');
    expect(fs.readFileSync(path.join(`${directory}.held`, path.basename(file)), 'utf8')).toBe('current');
  });

  it.each([null, [], 42, true, { expectedHash: 1, content: 'x' }])('refuses a malformed save %j', async (body) => {
    const file = planFile('current');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    expect((await save(app, body)).status).toBe(400);
    expect(fs.readFileSync(file, 'utf8')).toBe('current');
  });

  it('refuses oversized writes without changing the plan', async () => {
    const file = planFile('current');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    expect((await save(app, { expectedHash: hashOf('current'), content: 'x'.repeat(MAX_PLAN_BYTES + 1) })).status).toBe(
      413,
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('current');
  });

  it('refuses non-regular plan files without blocking', async () => {
    const file = planFile('current');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const detail = await (await app.fetch(new Request(`http://host${routes.current.path}`))).json();
    expect(detail).toMatchObject({ unavailable: true, content: '' });
    expect((await save(app, { expectedHash: hashOf('current'), content: 'x' })).status).toBe(409);
  });

  it('refuses a save made against content the plan no longer holds', async () => {
    const file = planFile('# A plan\n\nstep one\n');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    // What write_plan does when the agent revises while a tab is open.
    fs.writeFileSync(file, '# A plan\n\nrewritten by the agent\n');

    const response = await save(app, { expectedHash: hashOf('# A plan\n\nstep one\n'), content: 'the reader edit' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ hash: hashOf('# A plan\n\nrewritten by the agent\n') });
    expect(fs.readFileSync(file, 'utf8')).toBe('# A plan\n\nrewritten by the agent\n');
  });

  it('refuses a save for a session that has written no plan', async () => {
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(undefined) });

    expect((await save(app, { expectedHash: '', content: 'x' })).status).toBe(404);
  });

  it('refuses a body that is not a save', async () => {
    const file = planFile('# A plan\n');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    expect((await save(app, 'not json')).status).toBe(400);
    expect((await save(app, { content: 'x' })).status).toBe(400);
    expect((await save(app, { expectedHash: 'x' })).status).toBe(400);
  });

  it('refuses to write through a plan path that has become a symlink', async () => {
    const file = planFile('# A plan\n');
    const target = path.join(path.dirname(file), 'elsewhere.md');
    fs.writeFileSync(target, '# A plan\n');
    fs.rmSync(file);
    fs.symlinkSync(target, file);
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    const response = await save(app, { expectedHash: hashOf('# A plan\n'), content: 'through the link' });

    expect(response.status).toBe(409);
    expect(fs.readFileSync(target, 'utf8')).toBe('# A plan\n');
  });

  it('does not redirect a guarded write when the checked path is replaced', async () => {
    const file = planFile('current');
    const target = path.join(path.dirname(file), 'unrecorded');
    fs.writeFileSync(target, 'private');
    const lstat = asyncFs.lstat.bind(asyncFs);
    let replaced = false;
    vi.spyOn(asyncFs, 'lstat').mockImplementation(async (...args) => {
      const stats = await lstat(...args);
      if (args[0] === file && !replaced) {
        replaced = true;
        fs.unlinkSync(file);
        fs.symlinkSync(target, file);
      }
      return stats;
    });
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const response = await save(app, { expectedHash: hashOf('current'), content: 'replacement' });
    expect(response.status).toBe(409);
    expect(replaced).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('private');
  });

  it('refuses to write a plan file that gained a second name', async () => {
    const file = planFile('# A plan\n');
    fs.linkSync(file, path.join(path.dirname(file), 'also-here.md'));
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });

    expect((await save(app, { expectedHash: hashOf('# A plan\n'), content: 'x' })).status).toBe(409);
  });
});

/**
 * The status line is the whole signal the cockpit's activity group runs on: it
 * decides whether the group appears, what it says, and, by changing, when an
 * open tab re-reads. It survives a round trip or the dock shows the wrong plan.
 */
describe('the plan status line', () => {
  it('round-trips the title and the stamp', () => {
    expect(parsePlanStatus(formatPlanStatus('a-plan', '10:04:50'))).toEqual({ title: 'a-plan', stamp: '10:04:50' });
  });

  it('keeps a title that contains the separator whole', () => {
    const status = formatPlanStatus('read · write · plan', '10:04:50');

    expect(parsePlanStatus(status)).toEqual({ title: 'read · write · plan', stamp: '10:04:50' });
  });

  it('reads a line the session themed, because statuses reach a plugin raw', () => {
    expect(parsePlanStatus(`[33m${formatPlanStatus('a-plan', '10:04:50')}[0m`)).toEqual({
      title: 'a-plan',
      stamp: '10:04:50',
    });
  });

  it('reports nothing for a session that published nothing', () => {
    expect(parsePlanStatus(undefined)).toBeUndefined();
    expect(parsePlanStatus('')).toBeUndefined();
    expect(parsePlanStatus('   ')).toBeUndefined();
  });

  it('takes a line with no stamp as a title on its own', () => {
    expect(parsePlanStatus('a-plan')).toEqual({ title: 'a-plan', stamp: '' });
  });
});

/**
 * The generated client builds absolute URLs and the host mounts the app under a
 * prefix it strips, so the two agree only as long as the URL, minus the mount,
 * is a route the app declares.
 */
describe('the plans API as a host mounts it', () => {
  it('addresses the session mount, with no query either side ever read', () => {
    const MOUNT = '/api/workspaces/test-workspace/sessions/s1';

    expect(client.session('s1').current.url()).toBe(`${MOUNT}/plugins/${API_BASE_PATH}/current`);
    expect(client.session('s1').save.url()).toBe(`${MOUNT}/plugins/${API_BASE_PATH}/content`);
    expect(client.session('s1').save.spec.method).toBe('PUT');
    expect(client.session('s1').current.url()).not.toContain('?');
  });

  it('answers on the full path, and refuses one outside its mount', async () => {
    const apiWithHome = {
      ...api,
      start: (context: Parameters<typeof api.start>[0]) => api.start({ ...context, homeDirectory: '/home/test' }),
    };
    const mounted = mountPackageApi(apiWithHome, { scope: 'session', sessionId: 's1', cwd: '/repo' });

    expect(mounted.mountPath).toBe(`/api/plugins/${API_BASE_PATH}`);
    // No pointer exists for this made-up session, so the route is reached and
    // answers 404 from its own logic rather than from the mount missing it.
    expect((await mounted.fetch(`/api/plugins/${API_BASE_PATH}${routes.current.path}`)).status).toBe(404);
    expect((await mounted.fetch('/api/plugins/elsewhere/current')).status).toBe(404);
    mounted.close();
  });
});

describe('guarded Plan Effect lifecycle', () => {
  it('warns without private details and never retries a failed overwrite', async () => {
    const file = planFile('original');
    const app = createPlanApi({ path: testPath, sessionId: 's1', pointers: pointing(recordFor(file)) });
    const open = vi
      .spyOn(asyncFs, 'open')
      .mockRejectedValue(Object.assign(new Error('private storage detail'), { code: 'EIO' }));
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await save(app, { expectedHash: hashOf('original'), content: 'replacement' });
    expect(response.status).toBe(409);
    expect(open).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(stdout).not.toHaveBeenCalled();
    const messages = JSON.stringify(output.mock.calls);
    expect(messages).toContain('Plan overwrite failed; the write was not retried.');
    expect(messages).not.toContain('private storage detail');
    expect(await response.text()).not.toContain('private storage detail');
  });
  it('rejects a missing mounted capability and never follows a final symlink during review', async () => {
    const file = planFile('authoritative');
    await expect(Effect.runPromise(readPlanTextEffect(file, undefined, null))).rejects.toThrow('guarded files');
    const link = file + '.link';
    fs.symlinkSync(file, link);
    await expect(Effect.runPromise(readPlanTextEffect(link))).rejects.toThrow();
  });
  it('holds the publication through parent sync even if cancelled after staging', async () => {
    const directory = path.dirname(planFile('initial'));
    const platform = createNodePlatform();
    const controller = new AbortController();
    const link = asyncFs.link.bind(asyncFs);
    const open = vi.spyOn(asyncFs, 'open');
    const publish = vi.spyOn(asyncFs, 'link').mockImplementation(async (from, to) => {
      controller.abort();
      await link(from, to);
    });
    const result = await Effect.runPromiseExit(
      writeNewPlanFileEffect(testPath, directory, 'new.md', '# Saved', platform.env(directory), platform.guardedFiles),
      { signal: controller.signal },
    );
    expect(result._tag).toBe('Failure');
    expect(publish).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(fs.realpathSync(directory), 'r');
    expect(fs.readFileSync(path.join(directory, 'new.md'), 'utf8')).toBe('# Saved');
    expect(fs.statSync(path.join(directory, 'new.md')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(directory).some((name) => name.endsWith('.tmp'))).toBe(false);
  });
  it('reports directory I/O failure without retrying an already published file', async () => {
    const directory = path.dirname(planFile('initial'));
    const open = asyncFs.open.bind(asyncFs);
    const link = vi.spyOn(asyncFs, 'link');
    vi.spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
      if (args[0] === fs.realpathSync(directory))
        throw Object.assign(new Error('sync directory failed'), { code: 'EIO' });
      return open(...args);
    });
    await expect(Effect.runPromise(writeNewPlanFileEffect(testPath, directory, 'new.md', 'saved'))).rejects.toThrow(
      'sync directory failed',
    );
    expect(link).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(directory, 'new.md'), 'utf8')).toBe('saved');
  });
  it('does not write or strand the next writer if interrupted in the canonical queue', async () => {
    const file = planFile('original');
    const canonical = fs.realpathSync(file);
    const abort = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = fileMutationRunner.forKey(canonical)(() => gate);
    const queued = vi.spyOn(fileMutationRunner, 'forKey');
    const pending = Effect.runPromiseExit(
      overwritePlanFileEffect(testPath, file, 'cancelled', hashOf('original'), MAX_PLAN_BYTES),
      { signal: abort.signal },
    );
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledWith(canonical));
      abort.abort();
      expect((await pending)._tag).toBe('Failure');
    } finally {
      release();
      await held;
    }
    const saved = await Effect.runPromise(
      overwritePlanFileEffect(testPath, file, 'next', hashOf('original'), MAX_PLAN_BYTES),
    );
    expect(saved?.written).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('next');
  });
  it('cancels an oversized streaming save envelope without touching the plan', async () => {
    const file = planFile('original');
    const app = createPlanApi({ path: testPath, sessionId: 's', pointers: pointing(recordFor(file)) });
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(7 * MAX_PLAN_BYTES));
      },
      cancel,
    });
    const init: RequestInit & { duplex: 'half' } = { method: 'PUT', body, duplex: 'half' };
    const response = await app.fetch(new Request('http://host' + routes.save.path, init));
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });
});
