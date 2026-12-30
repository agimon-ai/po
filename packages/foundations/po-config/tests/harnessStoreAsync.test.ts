import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  HARNESS_STATE_POINTER,
  createHarnessSessionAsync,
  disposeHarnessStateAsync,
  loadHarnessStateAsync,
  snapshotHarnessStateAsync,
  updateHarnessStateAsync,
} from '../src/exports/harnessStore';
import { HARNESS_STATE_KEYS, readHarnessState } from '../src/services/harnessState';

let workDir: string;
let env: FileSystem;

beforeEach(async () => {
  workDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-harness-async-')));
  env = createNodePlatform().env(workDir);
});

afterEach(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

const baseState = () => ({
  ...readHarnessState({}, undefined, path),
  root: workDir,
  domains: ['default'],
  preset: 'builder',
});

describe('the async harness store', () => {
  it('captures the file and environment in a detached session snapshot', async () => {
    const environment: NodeJS.ProcessEnv = {};
    const filePath = await createHarnessSessionAsync(
      env,
      baseState(),
      { directory: workDir, environment, pid: process.pid },
      context,
      path,
    );

    const loaded = await loadHarnessStateAsync(env, environment, context, undefined, path, { pid: process.pid });
    expect(loaded).toEqual({ filePath, owned: true, state: baseState() });
    expect(loaded.owned).toBe(true);
    expect(await snapshotHarnessStateAsync(env, environment, context, path, { pid: process.pid })).toEqual({
      ...loaded,
      environment: expect.objectContaining(environment),
    });
  });

  it('uses the environment fallback, a missing pointer and a corrupt file', async () => {
    const fallback: NodeJS.ProcessEnv = { [HARNESS_STATE_KEYS.root]: workDir };
    expect(await loadHarnessStateAsync(env, fallback, context, undefined, path)).toEqual({
      owned: false,
      state: readHarnessState(fallback, undefined, path),
    });

    const missing: NodeJS.ProcessEnv = { [HARNESS_STATE_POINTER]: path.join(workDir, 'absent.json') };
    expect(await loadHarnessStateAsync(env, missing, context, undefined, path)).toEqual({
      owned: false,
      state: readHarnessState(missing, undefined, path),
    });

    const corruptPath = path.join(workDir, 'corrupt.json');
    await fs.writeFile(corruptPath, '{"version":9}');
    const corrupt: NodeJS.ProcessEnv = { [HARNESS_STATE_POINTER]: corruptPath };
    const asyncReports: string[] = [];
    expect(await loadHarnessStateAsync(env, corrupt, context, (key) => asyncReports.push(key), path)).toEqual({
      owned: false,
      state: readHarnessState(corrupt, undefined, path),
    });
    expect(asyncReports).toEqual([HARNESS_STATE_POINTER]);
  });

  it('writes a private file and marks unclaimed children', async () => {
    const environment: NodeJS.ProcessEnv = {};
    const filePath = await createHarnessSessionAsync(
      env,
      baseState(),
      { directory: workDir, environment, pid: process.pid },
      context,
      path,
    );
    expect(environment[HARNESS_STATE_POINTER]).toBe(filePath);
    expect(environment[HARNESS_STATE_KEYS.root]).toBe(workDir);
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    expect(await loadHarnessStateAsync(env, environment, context, undefined, path, { pid: process.pid })).toEqual({
      filePath,
      owned: true,
      state: baseState(),
    });

    const unclaimed: NodeJS.ProcessEnv = {};
    const childPath = await createHarnessSessionAsync(
      env,
      baseState(),
      { directory: path.join(workDir, 'child'), environment: unclaimed, unclaimed: true },
      context,
      path,
    );
    expect(JSON.parse(await fs.readFile(childPath, 'utf8')).owner.pid).toBe(0);
  });

  it('queues concurrent patches to one file so none is lost', async () => {
    const environment: NodeJS.ProcessEnv = {};
    const filePath = await createHarnessSessionAsync(
      env,
      baseState(),
      { directory: workDir, environment, pid: process.pid },
      context,
      path,
    );
    const patches = Array.from({ length: 12 }, (_, index) => ({ [`k${index}`]: index }));
    await Promise.all(
      patches.map((patch) =>
        updateHarnessStateAsync(env, patch as never, environment, context, path, {
          pid: process.pid,
          temporaryDirectory: workDir,
        }),
      ),
    );
    const state = JSON.parse(await fs.readFile(filePath, 'utf8')).state as Record<string, unknown>;
    for (let index = 0; index < patches.length; index += 1) expect(state[`k${index}`]).toBe(index);
    expect(state.domains).toEqual(['default']);
  });

  it('copies a file it does not own before writing, and disposes only its own', async () => {
    const parentPath = path.join(workDir, 'parent', 'harness-state.json');
    await fs.mkdir(path.dirname(parentPath), { recursive: true });
    const parentFile = { version: 1, owner: { pid: process.pid + 1, startedAt: '' }, state: baseState() };
    await fs.writeFile(parentPath, JSON.stringify(parentFile));
    const environment: NodeJS.ProcessEnv = { [HARNESS_STATE_POINTER]: parentPath };

    await Promise.all([
      updateHarnessStateAsync(env, { domains: ['a'] }, environment, context, path, {
        pid: process.pid,
        temporaryDirectory: workDir,
      }),
      updateHarnessStateAsync(env, { preset: 'reviewer' }, environment, context, path, {
        pid: process.pid,
        temporaryDirectory: workDir,
      }),
    ]);
    const adopted = environment[HARNESS_STATE_POINTER]!;
    expect(adopted).not.toBe(parentPath);
    expect(JSON.parse(await fs.readFile(parentPath, 'utf8'))).toEqual(parentFile);
    const loaded = await loadHarnessStateAsync(env, environment, context, undefined, path, { pid: process.pid });
    expect(loaded.owned).toBe(true);
    expect(loaded.state).toMatchObject({ domains: ['a'], preset: 'reviewer' });

    await disposeHarnessStateAsync(env, environment, context, path, { pid: process.pid });
    await expect(fs.access(adopted)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(environment[HARNESS_STATE_POINTER]).toBeUndefined();

    await disposeHarnessStateAsync(env, { [HARNESS_STATE_POINTER]: parentPath }, context, path);
    await fs.access(parentPath);
  });
});
