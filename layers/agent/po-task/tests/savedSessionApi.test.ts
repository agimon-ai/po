import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { emptyDocument } from '../src/models/task';
import { testPath } from './testPath';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('../src/services/taskStore', async (original) => {
  loaded();
  return original();
});
vi.mock('../src/services/taskProjection', async (original) => {
  loaded();
  return original();
});
vi.mock('../src/services/taskReadApi', async (original) => {
  loaded();
  return original();
});
vi.mock('../src/services/taskTool', () => {
  throw new Error('unexpected task tool import');
});

it('loads persistence only on demand and pages an injected saved board without writing', async ({ onTestFinished }) => {
  const { default: contracts, apiContracts, loadSavedSessionApi } = await import('../src/exports/apiContracts');
  expect(contracts).toBe(apiContracts);
  expect(loaded).not.toHaveBeenCalled();
  const document = emptyDocument();
  document.tasks = [1, 2].map((id) => ({ id, subject: 'saved ' + id, status: 'pending' }));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-task-saved-'));
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  const directory = path.join(home, '.po', 'agent', 'po-task', 'saved');
  const file = path.join(directory, 'tasks.json');
  await fs.mkdir(directory, { recursive: true });
  const original = JSON.stringify(document);
  await fs.writeFile(file, original);
  const files = createNodePlatform().env(home);
  const readTextFile = vi.spyOn(files, 'readTextFile');
  const request = (query: string, method = 'GET') =>
    loadSavedSessionApi({
      path: testPath,
      sessionId: 'saved',
      cwd: home,
      homeDirectory: home,
      environment: {},
      files,
      request: new Request('http://po.local/tasks?group=active&limit=1' + query, { method }),
    });
  expect((await request('', 'POST')).status).toBe(405);
  expect(loaded).not.toHaveBeenCalled();
  const first = (await (await request('')).json()) as { next: string };
  expect(loaded).toHaveBeenCalledTimes(3);
  expect(readTextFile).toHaveBeenCalledWith(file, expect.anything());
  expect(first).toMatchObject({ summary: { total: 2, completed: 0 }, items: [{ subject: 'saved 1' }], total: 2 });
  expect(await (await request('&cursor=' + first.next)).json()).toMatchObject({ items: [{ subject: 'saved 2' }] });
  expect(await fs.readFile(file, 'utf8')).toBe(original);
  await fs.writeFile(file, '{');
  expect((await request('')).status).toBe(503);
  expect(await fs.readdir(directory)).toEqual(['tasks.json']);
  expect(await fs.readFile(file, 'utf8')).toBe('{');
});
