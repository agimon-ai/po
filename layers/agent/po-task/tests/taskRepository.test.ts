import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { makeAdmittedSessionReadContext } from '@agimon-ai/po-core/server';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { loadSavedSessionApi } from '../src/exports/apiContracts';
import workspaceRoot from '../src/extensions/workspaces/(backend)/root.server';
import { emptyDocument } from '../src/models/task';
import { taskProjectionCache } from '../src/services/taskProjection';
import { createTaskHandler } from '../src/services/taskReadApi';
import { TaskRepository, taskRepository } from '../src/services/taskRepository';
import { normalizeDocument } from '../src/services/taskStore';
import { testPath } from './testPath';

it('leases the workspace repository to siblings and builds a local fallback without an ancestor', async () => {
  const seen: (typeof taskRepository)[] = [];
  const plugin = defineEffectServerPlugin({
    name: 'task',
    provides: { workspace: [TaskRepository] },
    workspace: { roots: [workspaceRoot], contributions: {} },
    session: {
      roots: [
        defineRoot(
          Effect.map(TaskRepository, (repository) => {
            seen.push(repository);
          }),
          { inject: [TaskRepository] },
        ),
      ],
      contributions: {},
    },
  });
  const workspace = await PoServerScope.open('workspace');
  const platform = createNodePlatform();
  const hosts = (['workspace', 'session', 'session', 'session'] as const).map((scope) =>
    createPoServerHost({ scope, context: { scope, cwd: '/repo', onNotice: vi.fn() } }),
  );
  const sessions = [];
  try {
    await workspace.serve({ host: hosts[0]!, platform });
    await workspace.install([plugin]);
    for (const host of hosts.slice(1)) {
      const session = await PoServerScope.open('session', sessions.length < 2 ? workspace : undefined);
      sessions.push(session);
      await session.serve({ host, platform });
      await session.install([plugin]);
    }
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
  } finally {
    for (const session of sessions) await session.dispose();
    await workspace.dispose();
    for (const host of hosts) host.dispose();
  }
});

it('matches live GET projections and fences admitted reads without filesystem fallback', async () => {
  const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'saved', createdAt: 'now' };
  const controller = new AbortController();
  const snapshot = normalizeDocument({
    ...emptyDocument(),
    rev: 7,
    tasks: [{ id: 1, subject: 'saved', status: 'pending' }],
  });
  const readDocument = vi.fn(async () => JSON.stringify(snapshot));
  const readContext = makeAdmittedSessionReadContext({
    record,
    ...record,
    signal: controller.signal,
    revision: '1',
    readDocument,
  });
  const files = createNodePlatform().env(record.cwd);
  const disk = vi.spyOn(files, 'readTextFile');
  const saved = (request: Request, sessionId = record.sessionId) =>
    loadSavedSessionApi({
      readContext,
      sessionId,
      cwd: record.cwd,
      homeDirectory: '/home/person',
      environment: {},
      path: testPath,
      files,
      request,
    });
  const store = { snapshot, readFresh: async () => snapshot };
  const project = taskProjectionCache();
  const live = createTaskHandler(() => taskRepository.readGraph({ store, project }), { includeSummary: true });
  for (const suffix of ['?group=active', '/1', '/1/relations?direction=blockers']) {
    const request = new Request('http://po.local/tasks' + suffix);
    const result = (await (await saved(request)).json()) as Record<string, unknown>;
    expect(result).toMatchObject({ rev: 7 });
    expect(await (await live.fetch(request)).json()).toEqual({ ...result, generation: expect.any(String) });
  }
  const request = new Request('http://po.local/tasks/1');
  expect((await saved(request, 'other')).status).toBe(503);
  controller.abort();
  expect((await saved(request)).status).toBe(503);
  expect(readDocument).toHaveBeenCalledTimes(3);
  expect(disk).not.toHaveBeenCalled();
});
