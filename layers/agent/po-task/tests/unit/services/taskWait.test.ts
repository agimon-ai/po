import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { emptyDocument } from '../../../src/models/task';
import { taskWait } from '../../../src/services/taskRecovery/wait';
import { testPath } from '../../testPath';

it('reopens the live graph for each wait fence, covering transitive dependents and external writes', ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), 'task-wait-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'tasks.json');
  const owner = { cwd, workspaceId: 'w', sessionId: 's', environment: { PO_TASK_STORE: file } };
  const sessions = { isLive: vi.fn(() => true), scopes: vi.fn(() => [owner]) };
  const input = { path: testPath, sessions };
  const { read } = taskWait(input, createNodePlatform().privateDocuments);
  const check = () => read('s', ['1']);
  expect(check()).toBeUndefined();
  const write = (tasks: unknown[]) => writeFileSync(file, JSON.stringify({ ...emptyDocument(), tasks }));
  const task = (id: number, ...blockedBy: number[]) => ({ id, subject: 'work', status: 'pending', blockedBy });
  const tasks = [
    task(1),
    task(2, 1),
    task(3, 2),
    task(4),
    task(5, 4),
    { ...task(6), delegation: { state: 'running' } },
  ];
  write(tasks);
  const facts = check();
  expect(facts).toMatchObject({ blockedTaskIds: ['1', '2', '3'], eligibleUnblockedTaskIds: ['4'] });
  expect(check()).toEqual(facts);
  write([...tasks, task(7, 3)]);
  expect(check()?.revision).not.toBe(facts?.revision);
  expect(check()?.blockedTaskIds).toContain('7');
  for (const ids of [[], ['01'], ['8']]) expect(read('s', ids)).toBeUndefined();
  expect(read('other', ['1'])).toBeUndefined();
  expect(taskWait(input).read('s', ['1'])).toBeUndefined();
  sessions.scopes.mockReturnValueOnce([owner, owner]);
  expect(check()).toBeUndefined();
  sessions.isLive.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(check()).toBeUndefined();
  for (const bad of [
    task(1),
    task(7, 8),
    task(7, 7),
    { ...task(7), status: 'unknown' },
    { ...task(7), blockedBy: '2' },
  ]) {
    write([...tasks, bad]);
    expect(check()).toBeUndefined();
  }
  writeFileSync(file, '{');
  expect(check()).toBeUndefined();
});
