import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { makeAdmittedSessionReadContext } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import { expect, it, vi } from 'vitest';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

it('preserves saved sidebar GET responses with admitted read contexts without waking the session', async ({
  onTestFinished,
}) => {
  // Load checkout sources through Vitest rather than previously built plugin bundles.
  type Contract = { loadSavedSessionApi: (input: object) => Promise<Response> };
  const { loadSavedSessionApi: task } = await vi.importActual<Contract>(
    '../../../../../layers/agent/po-task/src/exports/apiContracts',
  );
  const { loadSavedSessionApi: team } = await vi.importActual<Contract>(
    '../../../../../layers/agent/po-team/src/exports/apiContracts',
  );
  const { loadSavedSessionApi: artifacts } = await vi.importActual<Contract>(
    '../../../../foundations/po-artifact/src/exports/apiContracts',
  );
  const { loadSavedSessionApi: plans } = await vi.importActual<Contract>(
    '../../../../modes/po-plan/src/exports/apiContracts',
  );
  const { PlanPointerService } = await vi.importActual<{
    PlanPointerService: new (options: object) => { write(id: string, record: object): Promise<void> };
  }>('../../../../modes/po-plan/src/services/planPointer');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-saved-sidebar-')));
  onTestFinished(() => fs.rm(cwd, { recursive: true, force: true }));
  const platform = createNodePlatform();
  const hub = createHeadlessHub({ platform, manager: { closeSession: vi.fn() } as never });
  onTestFinished(() => hub.close());
  await hub.serveScope({ scope: 'workspace', workspaceId: 'w', workspaceRoot: cwd, onNotice: vi.fn() });
  const record = { sessionId: 'saved', workspaceId: 'w', cwd, name: 'Saved', createdAt: '2025-01-02' };
  const root = path.join(cwd, 'saved');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'note.txt'), 'hello');
  const file = path.join(cwd, 'plan.md');
  await fs.writeFile(file, '# Saved');
  const environment = { PI_CODING_AGENT_DIR: cwd };
  const pointers = new PlanPointerService({ path: platform.path!, env: environment, homeDirectory: cwd });
  await pointers.write('saved', { path: file, title: 'plan', writtenAt: '2026-08-27T00:00:00.000Z', planId: '1' });
  const board = path.join(cwd, 'po-task', 'saved');
  await fs.mkdir(board, { recursive: true });
  await fs.writeFile(
    path.join(board, 'tasks.json'),
    JSON.stringify({ version: 1, rev: 1, nextId: 2, tasks: [{ id: 1, subject: 'saved task', status: 'pending' }] }),
  );
  let admitted = false;
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    dormantSessions: () => [record],
    readDormantApi: async (saved, basePath, request) => {
      const input = {
        sessionId: saved.sessionId,
        cwd: saved.cwd,
        homeDirectory: cwd,
        path: platform.path!,
        files: platform.env(cwd),
        request,
        environment:
          basePath === 'artifacts' && !admitted ? { ...environment, PO_SESSION_ARTIFACT_DIR: root } : environment,
        ...(admitted
          ? {
              readContext: makeAdmittedSessionReadContext({
                record: saved,
                sessionId: 'saved',
                workspaceId: 'w',
                signal: request.signal,
                revision: '1',
                ...(basePath === 'artifacts' ? { artifactRoot: root } : {}),
              }),
            }
          : {}),
      };
      switch (basePath) {
        case 'task':
          return task(input);
        case 'plans':
          return plans(input);
        case 'artifacts':
          return artifacts(input);
        case 'team':
          return team({
            ...input,
            childRunSummaries: [{ runId: 'run', state: 'completed' }, { runId: 'invalid/run' }],
          });
        default:
          return undefined;
      }
    },
  });
  onTestFinished(() => server.close());
  const base = server.url + '/api/workspaces/w/sessions/saved/plugins/';
  for (const [route, expected] of [
    ['task/tasks?group=active&limit=1', { items: [{ subject: 'saved task' }] }],
    ['plans/current', { content: '# Saved' }],
    ['artifacts/?scope=artifacts', { items: [{ path: 'note.txt' }] }],
    ['team/runs?preview=1', { childRunSummaries: [{ runId: 'run', state: 'completed' }] }],
  ] as const) {
    admitted = false;
    const legacy = await fetch(base + route);
    expect(legacy.status, route).toBe(200);
    const body = await legacy.json();
    expect(body).toMatchObject(expected);
    admitted = true;
    const current = await fetch(base + route);
    expect(current.status, route).toBe(200);
    expect(await current.json()).toEqual(body);
  }
  expect(hub.session('saved')).toBeUndefined();
});
