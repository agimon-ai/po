import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { makeAdmittedSessionReadContext } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { PoTeamExpectedError } from '../../src/dataTypes/teamErrors';
import { loadSavedSessionApi } from '../../src/exports/apiContracts';
import {
  createTeamApiHandler,
  createTeamSessionApi,
} from '../../src/extensions/workspaces/sessions/(backend)/api/_lib/sessionApi';
import { AgentDiscoveryService } from '../../src/services/agentDiscovery';
import { TeamAgentConfigService } from '../../src/services/teamAgentConfig';
import { createTeamCatalog } from '../../src/services/workspaceEngine';
import type { RunPage, SubagentCatalogPayload } from '../../src/types/webSubagents';
import { testPath } from '../support/testPath';

const pluginAgent = {
  name: 'plugins.reviewer',
  source: 'plugin' as const,
  description: 'Reviews changes.',
  filePath: '/projection/agents/reviewer.md',
};

describe('the Team session catalog API', () => {
  it('keeps run history unavailable without a session reader and never falls back to discovery', async () => {
    const read = vi.fn(() => ({ agents: [], models: [] }));
    const api = createTeamApiHandler({ cwd: '/repo', read });
    for (const query of ['', '?offset=0', '?runId=private']) {
      const response = await api.fetch(new Request('http://session/runs' + query));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found.' });
    }
    expect(read).not.toHaveBeenCalled();
    api.close();
  });

  it('serves only bounded owner summaries for the exact saved preview request', async () => {
    const childRunSummaries = Array.from({ length: 11 }, (_, i) => ({
      runId: String(i),
      agent: 'reviewer',
      task: 'private',
      cwd: '/repo',
      tail: ['secret'],
    }));
    const request = new Request('http://session/runs?preview=1');
    const response = await loadSavedSessionApi({ request, childRunSummaries });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      childRunSummaries: childRunSummaries.slice(0, 10).map(({ runId, agent }) => ({ runId, agent })),
    });
    expect((await loadSavedSessionApi({ request })).status).toBe(404);
    for (const path of ['/catalog', '/runs', '/runs?offset=0', '/runs?preview=1&runId=x']) {
      expect(
        (await loadSavedSessionApi({ request: new Request('http://session' + path), childRunSummaries })).status,
      ).toBe(404);
    }
    expect(
      (await loadSavedSessionApi({ request: new Request(request.url, { method: 'POST' }), childRunSummaries })).status,
    ).toBe(405);
  });

  it('pages run summaries and reads full details only from the mounted session', async () => {
    const task = '界'.repeat(100000);
    const runs = Array.from({ length: 513 }, (_, index) => ({
      runId: String(index),
      agent: 'reviewer',
      state: 'done' as const,
      rawState: 'completed',
      task,
      startedAt: index,
      lastUpdate: index,
      cwd: '/repo',
      tail: [],
      promptWithheld: index === 1,
    }));
    const api = createTeamApiHandler({ cwd: '/repo', read: () => ({ agents: [], models: [] }), readRuns: () => runs });
    const get = (query: string) => api.fetch(new Request('http://session/runs?' + query));
    const read = async (query: string) => (await (await get(query)).json()) as RunPage;
    expect(await (await get('preview=1')).json()).toEqual({
      childRunSummaries: Array.from({ length: 10 }, (_, i) => ({
        runId: String(512 - i),
        agent: 'reviewer',
        state: 'completed',
      })),
    });
    expect((await get('preview=1&runId=0')).status).toBe(400);
    const page = await read('offset=256');
    expect(page.next).toBe(512);
    expect(page.runs[0]).toMatchObject({ runId: '256', hasDetail: true });
    expect(page.runs[0]!.task.length).toBe(160);
    expect((await read('offset=512')).runs[0]!.runId).toBe('0');
    expect((await read('runId=0')).runs[0]!.task).toBe(task);
    expect((await read('runId=1')).runs[0]!.task).toBe('');
    expect((await get('runId=another-session')).status).toBe(404);
    expect((await get('offset=-1')).status).toBe(400);
    api.close();
  });

  it('discovers from the session cwd and returns plugin agents', async () => {
    const read = vi.fn(() => ({ agents: [pluginAgent], models: ['team/model'] }));
    const api = createTeamApiHandler({ cwd: '/workspace/project', read });

    const response = await api.fetch(new Request('http://session/catalog'));

    expect(response.status).toBe(200);
    expect(read).toHaveBeenCalledWith('/workspace/project');
    await expect(response.json()).resolves.toEqual({
      cwd: '/workspace/project',
      agents: [{ ...pluginAgent, fallbackModels: [], tools: [], skills: [], extensions: [], defaultContext: 'fresh' }],
      models: ['team/model'],
    });
  });

  it('keeps discovery failures visible to the hub', async () => {
    const api = createTeamApiHandler({
      cwd: '/workspace/project',
      read: () => {
        throw new Error('bad projected agent');
      },
    });

    const response = await api.fetch(new Request('http://session/catalog'));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'bad projected agent' });
  });

  it('validates and dispatches a direct run request', async () => {
    const launch = vi.fn(async () => ({ runId: 'run-1' }));
    const handler = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      launch,
    });
    const request = (body: unknown) =>
      new Request('http://session/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const accepted = await handler.fetch(request({ agent: 'reviewer', task: 'Review', fork: false }));
    expect(accepted.status).toBe(201);
    await expect(accepted.json()).resolves.toEqual({ runId: 'run-1' });
    expect(launch).toHaveBeenCalledWith({ agent: 'reviewer', task: 'Review', fork: false });

    const invalid = await handler.fetch(request({ agent: '', task: 'Review', fork: false }));
    expect(invalid.status).toBe(400);
    expect(launch).toHaveBeenCalledOnce();
  });

  it('rejects malformed input and reports a failed server launch', async () => {
    const launch = vi.fn(async () => {
      throw new Error('Agent is unavailable.');
    });
    const handler = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      launch,
    });
    const malformed = await handler.fetch(new Request('http://session/run', { method: 'POST', body: '{' }));
    expect(malformed.status).toBe(400);
    expect(launch).not.toHaveBeenCalled();

    const failed = await handler.fetch(
      new Request('http://session/run', {
        method: 'POST',
        body: JSON.stringify({ agent: 'reviewer', task: 'Review', fork: true }),
      }),
    );
    expect(failed.status).toBe(409);
    await expect(failed.json()).resolves.toEqual({ error: 'Agent is unavailable.' });
  });

  it('rejects unsupported methods and paths without reading the catalog', async () => {
    const read = vi.fn(() => ({ agents: [], models: [] }));
    const api = createTeamApiHandler({ cwd: '/workspace/project', read });
    for (const request of [
      new Request('http://session/other'),
      new Request('http://session/catalog', { method: 'POST' }),
    ]) {
      const response = await api.fetch(request);
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'Not found.' });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('reports non-Error failures', async () => {
    const api = createTeamApiHandler({
      cwd: '/workspace/project',
      read: vi.fn<() => Promise<never>>().mockRejectedValue('catalog unavailable'),
    });
    const response = await api.fetch(new Request('http://session/catalog'));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'catalog unavailable' });
  });
});

describe('the Team session control API', () => {
  const post = (route: string, body: unknown) =>
    new Request(`http://session${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const delivered = {
    requestId: 'req-1',
    index: 0,
    state: 'delivered' as const,
    message: 'Native child accepted the steer request.',
  };

  it('steers a run with trimmed input and the request signal', async () => {
    const steer = vi.fn(async () => delivered);
    const handler = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      steer,
    });

    const response = await handler.fetch(post('/steer', { runId: ' run-1 ', message: '  focus on tests  ' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(delivered);
    expect(steer).toHaveBeenCalledWith({ runId: 'run-1', message: 'focus on tests' }, expect.any(AbortSignal));
  });

  it('passes a refused or unacknowledged steer through as a result', async () => {
    for (const state of ['failed', 'pending'] as const) {
      const result = { requestId: 'req-2', index: 0, state, message: `child said ${state}` };
      const handler = createTeamApiHandler({
        cwd: '/workspace/project',
        read: async () => ({ agents: [], models: [] }),
        steer: async () => result,
      });
      const response = await handler.fetch(post('/steer', { runId: 'run-1', message: 'go' }));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(result);
    }
  });

  it('rejects malformed steer input without steering', async () => {
    const steer = vi.fn(async () => delivered);
    const handler = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      steer,
    });
    for (const body of [
      '{',
      [],
      { runId: 'run-1' },
      { runId: 'run-1', message: '   ' },
      { runId: '', message: 'go' },
      { runId: 1, message: 'go' },
      { runId: 'run-1', message: 'go', targetIndex: 1 },
    ]) {
      const response = await handler.fetch(post('/steer', body));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid steer request.' });
    }
    expect(steer).not.toHaveBeenCalled();
  });

  it('maps an inactive run to 404 and any other failure to 409', async () => {
    const cases: Array<[unknown, number, string]> = [
      [
        new PoTeamExpectedError({
          code: 'run_not_found',
          detail: "No active run matches 'run-1'.",
          retryable: false,
          recovery: 'retry',
        }),
        404,
        'This run is not active.',
      ],
      [new Error("Child run 'run-1' is no longer active."), 409, "Child run 'run-1' is no longer active."],
      ['offline', 409, 'offline'],
    ];
    for (const [failure, status, error] of cases) {
      const handler = createTeamApiHandler({
        cwd: '/workspace/project',
        read: async () => ({ agents: [], models: [] }),
        steer: vi.fn<() => Promise<never>>().mockRejectedValue(failure),
      });
      const response = await handler.fetch(post('/steer', { runId: 'run-1', message: 'go' }));
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    }
  });

  it('stops a run, validates the request and reports an inactive run', async () => {
    const stop = vi.fn(async () => ({ requestId: 'req-stop' }));
    const handler = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      stop,
    });

    const accepted = await handler.fetch(post('/stop', { runId: ' run-1 ' }));
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toEqual({ requestId: 'req-stop' });
    expect(stop).toHaveBeenCalledWith({ runId: 'run-1' });

    for (const body of ['{', { runId: '' }, { runId: 'run-1', reason: 'x' }]) {
      const response = await handler.fetch(post('/stop', body));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid stop request.' });
    }
    expect(stop).toHaveBeenCalledOnce();

    const gone = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      stop: async () => {
        throw new PoTeamExpectedError({
          code: 'run_not_found',
          detail: "Native run 'run-1' is no longer active.",
          retryable: false,
          recovery: 'retry',
        });
      },
    });
    const missing = await gone.fetch(post('/stop', { runId: 'run-1' }));
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'This run is not active.' });
  });

  it('keeps the control routes closed when unwired or called with the wrong method', async () => {
    const unwired = createTeamApiHandler({ cwd: '/workspace/project', read: async () => ({ agents: [], models: [] }) });
    const wired = createTeamApiHandler({
      cwd: '/workspace/project',
      read: async () => ({ agents: [], models: [] }),
      steer: async () => delivered,
      stop: async () => ({ requestId: 'req-stop' }),
    });
    const cases: Array<[typeof wired, Request]> = [
      [unwired, post('/steer', { runId: 'run-1', message: 'go' })],
      [unwired, post('/stop', { runId: 'run-1' })],
      [wired, new Request('http://session/steer')],
      [wired, new Request('http://session/stop')],
    ];
    for (const [handler, request] of cases) {
      const response = await handler.fetch(request);
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'Not found.' });
    }
  });

  it('launches with each session-owned configuration rather than process defaults', async () => {
    const spawn = vi.fn(async (..._args: unknown[]) => ({ outcomes: [{ runId: 'run-1' }] }));
    const runtime = {
      spawnPlanner: { spawn },
      asyncJobTracker: { forSession: () => ({ list: () => [{ runId: 'run-1', status: 'running' }], track: vi.fn() }) },
    } as unknown as Parameters<typeof createTeamSessionApi>[0];
    for (const maxSubagentDepth of [2, 7]) {
      const config = { maxSubagentDepth };
      const execution = {
        sessionId: `session-${maxSubagentDepth}`,
        cwd: '/workspace/project',
        environment: { PI_CODING_AGENT_DIR: `/admitted/${maxSubagentDepth}` },
      } as unknown as Parameters<typeof createTeamSessionApi>[1];
      const handler = createTeamSessionApi(runtime, execution, config).start({} as never);
      const response = await handler.fetch(post('/run', { agent: 'reviewer', task: 'Review', fork: false }));
      expect(response.status).toBe(201);
      expect(spawn.mock.calls.at(-1)?.[1]).toBe(config);
      expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ environment: execution.environment }), config);
    }
  });

  it('wires steer (resuming a finished run) and stop to the session management runtime', async () => {
    const job = { runId: 'run-1', status: 'running' };
    const management = {
      steer: vi.fn(async () => delivered),
      steerOrResume: vi.fn(async () => delivered),
      stop: vi.fn(async () => ({ requestId: 'req-stop' })),
    };
    const runtime = {
      management,
      asyncJobTracker: { forSession: () => ({ list: () => [job], track: vi.fn() }) },
    } as unknown as Parameters<typeof createTeamSessionApi>[0];
    const execution = {
      sessionId: 'session-1',
      cwd: '/workspace/project',
      environment: {},
    } as unknown as Parameters<typeof createTeamSessionApi>[1];
    const handler = createTeamSessionApi(runtime, execution, {}).start({} as never);

    expect((await handler.fetch(post('/steer', { runId: 'run-1', message: 'go' }))).status).toBe(200);
    expect((await handler.fetch(post('/stop', { runId: 'run-1' }))).status).toBe(200);

    // Guidance through the browser API is the person's, stamped by the server rather than the request,
    // and resumes a finished native run just as the main agent's steer does.
    expect(management.steerOrResume).toHaveBeenCalledWith(
      'run-1',
      { text: 'go', sender: { kind: 'human', name: 'You' } },
      expect.any(AbortSignal),
    );
    expect(management.stop).toHaveBeenCalledWith('run-1');
    const request = { runId: 'run-1', expectedRunId: 'run-1', message: 'next', liveOnly: true };
    expect((await handler.fetch(post('/steer', { ...request, expectedRunId: 'run-2' }))).status).toBe(400);
    const missing = await handler.fetch(post('/steer', { ...request, runId: 'run', expectedRunId: 'run' }));
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ code: 'run_not_active' });
    expect(management.steer).not.toHaveBeenCalled();
    expect((await handler.fetch(post('/steer', request))).status).toBe(200);
    management.steer.mockRejectedValueOnce(Object.assign(new Error('accepted then failed'), { code: 'run_busy' }));
    const lost = await handler.fetch(post('/steer', request));
    expect(lost.status).toBe(409);
    expect(await lost.json()).not.toHaveProperty('code');
    // Between the UI snapshot and dispatch the same execution can finish.
    job.status = 'completed';
    const finished = await handler.fetch(post('/steer', request));
    expect(finished.status).toBe(409);
    expect(await finished.json()).toMatchObject({ code: 'run_not_active' });
    expect(management.steer).toHaveBeenCalledTimes(2);
    expect(management.steerOrResume).toHaveBeenCalledOnce();
  });
});

describe('session-bound catalog discovery', () => {
  it('isolates plugin agents, user settings and model policy, and refreshes edited definitions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-api-isolation-'));
    const previous = { ...process.env };
    const write = (target: string, content: string): void => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const agent = (name: string, description: string) =>
      `---\nname: ${name}\ndescription: ${description}\n---\nPrivate system prompt.\n`;
    try {
      write(
        path.join(root, '.po/presets.yaml'),
        `layers:
  first:
    packages:
      - name: '@agimon-ai/po-team'
        config:
          models: [{model: model/first}]
  second:
    packages:
      - name: '@agimon-ai/po-team'
        config:
          models: [{model: model/second}]
preset:
  copilot: [first]
`,
      );
      write(path.join(root, '.pi/agents/shared.md'), agent('shared', 'project wins'));
      const mount = (name: string) => {
        const home = path.join(root, name);
        const plugins = path.join(home, 'plugins');
        write(path.join(plugins, `${name}.md`), agent(name, `${name} plugin`));
        write(path.join(plugins, 'shared.md'), agent('shared', 'plugin loses'));
        write(path.join(home, 'agent/agents/shared.md'), agent('shared', 'user loses'));
        write(path.join(home, 'agent/agents/user.md'), agent(`user-${name}`, 'user agent'));
        const environment = {
          HOME: home,
          PI_CODING_AGENT_DIR: path.join(home, 'agent'),
          PI_SUBAGENT_EXTRA_AGENT_DIRS: plugins,
          PO_ROOT: root,
          PO_LAYERS: name,
        };
        const io = {
          fs: createNodePlatform().env(root),
          context: BACKGROUND_CONTEXT,
          environment,
          homeDirectory: home,
          path: testPath,
          configDirName: '.pi',
        };
        const agentConfig = new TeamAgentConfigService(io);
        const snapshot = {
          harness: { ...readHarnessState({}, undefined, testPath), root, layers: [name] },
          settings: { projectTrust: 'ask' as const, subagents: { model: `model/${name}` } },
          requiresRelaunch: false,
        };
        agentConfig.bind(() => snapshot);
        const discovery = new AgentDiscoveryService(io, agentConfig);
        return createTeamApiHandler({
          cwd: root,
          read: async (cwd) => ({
            agents: (await discovery.discover(cwd, 'both')).agents,
            models: [...((await agentConfig.currentOrUndefined())?.models ?? [])],
          }),
          invalidate: () => discovery.invalidate(),
        });
      };
      const first = mount('first');
      const second = mount('second');
      const request = () => new Request('http://session/catalog');
      const a = (await (await first.fetch(request())).json()) as SubagentCatalogPayload;
      const b = (await (await second.fetch(request())).json()) as SubagentCatalogPayload;
      expect(a.agents.map((item: { name: string }) => item.name)).toEqual(['shared', 'user-first', 'first']);
      expect(b.agents.map((item: { name: string }) => item.name)).toEqual(['shared', 'user-second', 'second']);
      expect(a.models).toEqual(['model/first']);
      expect(b.models).toEqual(['model/second']);
      expect(a.agents[0]).toMatchObject({ source: 'project', description: 'project wins', model: 'model/first' });
      expect(JSON.stringify(a)).not.toContain('Private system prompt');
      write(path.join(root, 'first/plugins/first.md'), agent('first', 'edited immediately'));
      const refreshed = (await (await first.fetch(request())).json()) as SubagentCatalogPayload;
      expect(refreshed.agents.find((item: { name: string }) => item.name === 'first')?.description).toBe(
        'edited immediately',
      );
      expect(process.env).toEqual(previous);
      first.close();
      second.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('matches saved and live durable previews without reading live runs', async () => {
  const controller = new AbortController();
  const record = { sessionId: 's', workspaceId: 'w', cwd: '/repo', name: 'test', createdAt: 'now' };
  const readContext = makeAdmittedSessionReadContext({ ...record, record, revision: '1', signal: controller.signal });
  const request = new Request('http://session/runs?preview=1');
  const childRunSummaries = [{ runId: 'a', agent: 'private text', task: 'secret' }, { runId: 'invalid/path' }];
  const input = { request, readContext, childRunSummaries, sessionId: 's' };
  const saved = await loadSavedSessionApi(input);
  const readRuns = vi.fn(() => []);
  const api = createTeamApiHandler({
    cwd: record.cwd,
    readRuns,
    read: () => ({ agents: [], models: [] }),
    readPreview: async () => createTeamCatalog().previewChildRuns(childRunSummaries),
  });
  const live = await api.fetch(request);
  expect(await live.clone().json()).toEqual({ childRunSummaries: [{ runId: 'a' }] });
  expect(await live.json()).toEqual(await saved.json());
  expect(readRuns).not.toHaveBeenCalled();
  expect((await loadSavedSessionApi({ ...input, sessionId: 'other' })).status).toBe(404);
  controller.abort();
  await expect(loadSavedSessionApi(input)).rejects.toMatchObject({ name: 'AbortError' });
  api.close();
});
