import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readHarnessState } from '../src/services/harnessState';
import {
  createHarnessSessionAsync,
  loadHarnessStateAsync,
  updateHarnessStateAsync,
  HARNESS_STATE_POINTER,
} from '../src/services/harnessStore';
let workDir: string;
let environment: NodeJS.ProcessEnv;
const io = createNodePlatform().env(process.cwd());
const pid = process.pid;
const read = async () => (await loadHarnessStateAsync(io, environment, context, undefined, path, { pid })).state;
beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-harness-store-'));
  environment = {};
});
afterEach(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

/** Writes a state file the way another copy of this package would. */
async function rewriteAsOtherCopy(filePath: string, domains: string[]) {
  const file = JSON.parse(await fs.readFile(filePath, 'utf8')) as { state: { domains: string[] } };
  file.state.domains = domains;
  await fs.writeFile(filePath, JSON.stringify(file));
}

describe('the harness store across package copies', async () => {
  it('serves a rewrite of its own file instead of the cached read', async () => {
    const state = { ...readHarnessState({}, undefined, path), root: workDir, domains: ['default'] };
    const filePath = await createHarnessSessionAsync(
      io,
      state,
      { pid, environment, directory: workDir },
      context,
      path,
    );
    expect((await read()).domains).toEqual(['default']);

    await rewriteAsOtherCopy(filePath, ['default', 'blog']);
    expect((await read()).domains).toEqual(['default', 'blog']);
  });

  it('follows the pointer when another copy adopts a file of its own', async () => {
    const state = { ...readHarnessState({}, undefined, path), root: workDir, domains: ['default'] };
    await createHarnessSessionAsync(io, state, { pid, environment, directory: workDir }, context, path);
    expect((await read()).domains).toEqual(['default']);

    const adopted = path.join(workDir, 'adopted', 'harness-state.json');
    await createHarnessSessionAsync(
      io,
      { ...state, domains: ['development'] },
      { pid, directory: path.dirname(adopted), environment: {} },
      context,
      path,
    );
    environment[HARNESS_STATE_POINTER] = adopted;
    expect((await read()).domains).toEqual(['development']);
  });

  it('returns detached snapshots across reads and updates', async () => {
    const state = { ...readHarnessState({}, undefined, path), root: workDir, domains: ['default'] };
    await createHarnessSessionAsync(io, state, { pid, environment, directory: workDir }, context, path);
    const first = await read();
    expect(await read()).not.toBe(first);

    await updateHarnessStateAsync(io, { domains: ['testing'] }, environment, context, path, {
      pid,
      temporaryDirectory: workDir,
    });
    expect(first.domains).toEqual(['default']);
    expect((await read()).domains).toEqual(['testing']);
  });
});
