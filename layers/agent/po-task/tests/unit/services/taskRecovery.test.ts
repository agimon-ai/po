import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { taskRecovery } from '../../../src/services/taskRecovery';
import { testPath } from '../../testPath';

const task = {
  kind: 'task',
  workspaceId: 'w',
  sessionId: 's',
  taskId: 2,
  authorityPartition: JSON.stringify(['w', 's']),
} as const;

it('checks fresh numeric prerequisites only for the live owner and fails closed on lost evidence', async ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), 'task-recovery-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'tasks.json');
  const isLive = vi.fn(() => true);
  const sessions = {
    isLive,
    scopes: () => [{ cwd, workspaceId: 'w', sessionId: 's', environment: { PO_TASK_STORE: file } }],
  };
  const { exists, prerequisitesMet } = taskRecovery({
    path: testPath,
    fileSystem: createNodePlatform().env(cwd),
    sessions,
  });
  const check = () => prerequisitesMet(task);
  expect(await check()).toBe(false);
  writeFileSync(file, '{');
  expect(await check()).toBe(false);
  const target = { id: 2, status: 'in_progress', blockedBy: [1] };
  const write = (...tasks: unknown[]) => writeFileSync(file, JSON.stringify({ tasks }));
  write({ ...target, status: 'deleted' });
  expect(await exists(task)).toBe(false);
  write(target);
  expect(await exists(task)).toBe(true);
  expect(await check()).toBe(false);
  for (const status of ['pending', 'failed', 'deleted', 'completed']) {
    write(target, { id: 1, status });
    expect(await check()).toBe(status === 'completed');
  }
  expect(await prerequisitesMet({ ...task, authorityPartition: 'other' })).toBe(false);
  expect(await prerequisitesMet({ ...task, taskId: 3 })).toBe(false);
  write({ id: 2, status: 'pending' });
  expect(await check()).toBe(true);
  isLive.mockReturnValueOnce(true).mockReturnValue(false);
  expect(await check()).toBe(false);
  expect(await check()).toBe(false);
});
