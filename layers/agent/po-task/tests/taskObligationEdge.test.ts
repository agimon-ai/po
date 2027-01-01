import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { createTaskObligationService } from '../src/services/taskObligation';
import { TaskStore } from '../src/services/taskStore';
import { testPath } from './testPath';

vi.mock('../src/services/taskStore/sync', () => import('../src/services/taskStore/sync.edge'));
vi.mock('../src/services/paths', () => import('../src/services/paths/index.edge'));

it('requires explicit verification after cancelling the final sibling, even across edge readers', async ({
  onTestFinished,
}) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-obligation-'));
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  const fileSystem = createNodePlatform().env(home);
  const storePath = path.join(home, 'tasks.json');
  const open = () => new TaskStore({ path: testPath, fileSystem, storePath });
  const first = open();
  await first.mutate((doc) => ({
    document: { ...doc, nextId: 2, tasks: [{ id: 1, status: 'pending', subject: 'Review' }] },
    value: null,
  }));
  const service = createTaskObligationService(first, () => true);
  const second = createTaskObligationService(open(), () => true);
  const input = {
    taskId: 1,
    dispatchKey: 'owner:1',
    kind: 'network_ask' as const,
    expectedOutcome: 'answer',
    followUpAt: new Date().toISOString(),
  };
  const sibling = { ...input, dispatchKey: 'owner:2' };
  const claims = await Promise.all([service.recordIntent(input), second.recordIntent(input)]);
  expect(claims.filter((c) => c.created)).toHaveLength(1);
  await service.recordIntent(sibling);
  await second.markReturnReceived(input);
  const verify = { ...input, passed: true, evidenceRef: 'ref:1' };
  await service.verify(verify);
  await second.cancel(sibling);
  expect((await open().readAsync()).completionEvents ?? []).toHaveLength(0);
  await service.verify({ ...verify, evidenceRef: 'other' });
  expect((await open().readAsync()).completionEvents ?? []).toHaveLength(0);
  await Promise.all([service.verify(verify), second.verify(verify)]);
  expect((await open().readAsync()).completionEvents).toHaveLength(1);
});
