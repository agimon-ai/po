import { fileURLToPath } from 'node:url';

import { scanExtensions, resolveTarget, renderNativeEntry } from '@agimon-ai/po-build';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  sessionApiAddress: (sessionId: string) => ({ scope: 'session', workspaceId: 'w', sessionId }),
  nativeApiTransport: vi.fn(
    async (input: string) =>
      new Response(
        JSON.stringify(
          input.endsWith('/run')
            ? { runId: 'r' }
            : input.endsWith('/steer')
              ? { state: 'delivered', message: 'Delivered' }
              : { requestId: 'stop' },
        ),
      ),
  ),
}));

it('loads one native run and a bounded page through the session transport', async () => {
  const { readRuns } = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/catalog.native');
  const { nativeApiTransport } = await import('@agimon-ai/po-core/native');
  const transport = vi.mocked(nativeApiTransport);
  const signal = new AbortController().signal;
  for (const query of [{ runId: 'r1' }, { offset: '256' }] as const) {
    transport.mockResolvedValueOnce(Response.json({ runs: [{ runId: 'r1', task: 'Complete' }] }));
    expect((await readRuns('s', query, signal)).runs[0]?.task).toBe('Complete');
    expect(transport.mock.calls.at(-1)?.[0]).toContain(
      '/sessions/s/plugins/team/runs?' + ('runId' in query ? 'runId=r1' : 'offset=256'),
    );
  }
});

it('keeps the native catalog open state per session and lets a refresh keep it', async () => {
  const { catalog, openCatalog, closeCatalog, subagentCatalogChannel } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore.native');
  catalog.reset();
  for (const input of [null, [], { cwd: 4, agents: [] }, { cwd: 'w', agents: 'bad' }])
    expect(subagentCatalogChannel.parse(input)).toBeNull();
  const feed = (agents: unknown[], models?: unknown, warning?: unknown) =>
    subagentCatalogChannel.apply('s', subagentCatalogChannel.parse({ cwd: 'w', agents, models, warning })!);
  feed([{ name: 'reviewer' }, null], ['model', 4], 'partial');
  expect(catalog.select(catalog.store.state, 's')).toMatchObject({
    agents: [{ name: 'reviewer' }],
    models: ['model'],
    warning: 'partial',
  });
  openCatalog('s', 'Task');
  openCatalog('s', 'Task');
  feed([{ name: 'reviewer' }]);
  expect(catalog.select(catalog.store.state, 's')).toMatchObject({ open: true, openId: 2, task: 'Task', models: [] });
  closeCatalog('s');
  expect(catalog.select(catalog.store.state, 's')).toMatchObject({ open: false, task: '', openId: 2 });
  expect(catalog.select(catalog.store.state, 'other').open).toBe(false);
  catalog.reset();
});

it('opens a launched run now if listed, otherwise when it first arrives', async () => {
  const { subagents, subagentRunsChannel, expectLaunchRun, clearAutoOpen } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore.native');
  const state = () => subagents.select(subagents.store.state, 's');
  const feed = (runIds: string[]) =>
    subagentRunsChannel.apply(
      's',
      subagentRunsChannel.parse({ runs: runIds.map((runId) => ({ runId, state: 'running' })) })!,
    );
  subagents.reset();
  expectLaunchRun('s', 'late');
  expect(state()).toMatchObject({ pendingLaunchRunId: 'late', autoOpenRunId: undefined });
  feed(['other']);
  expect(state()).toMatchObject({ pendingLaunchRunId: 'late', autoOpenRunId: undefined });
  feed(['other', 'late']);
  expect(state()).toMatchObject({ pendingLaunchRunId: undefined, autoOpenRunId: 'late' });
  clearAutoOpen('s');
  expectLaunchRun('s', 'other');
  expect(state()).toMatchObject({ pendingLaunchRunId: undefined, autoOpenRunId: 'other' });
  subagents.reset();
});

it('rejects malformed native catalogs and preserves API refusal messages', async () => {
  const { fetchCatalog, launchAgent, steerRun, stopRun } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/catalog.native');
  const { nativeApiTransport } = await import('@agimon-ai/po-core/native');
  const transport = vi.mocked(nativeApiTransport);
  const agent = {
    name: 'reviewer',
    description: 'Review',
    filePath: '/agent.md',
    source: 'project',
    fallbackModels: [],
    tools: [],
    skills: [],
    extensions: [],
    defaultContext: 'fresh',
  };
  const signal = new AbortController().signal;
  transport.mockResolvedValueOnce(Response.json({ cwd: 'w', agents: [agent], models: [] }));
  expect(await fetchCatalog('s', signal)).toEqual({ cwd: 'w', agents: [agent], models: [] });
  for (const patch of [
    { source: 'unknown' },
    { packageName: 4 },
    { model: 4 },
    { fallbackModels: [4] },
    { defaultContext: 'bad' },
  ]) {
    transport.mockResolvedValueOnce(Response.json({ cwd: 'w', agents: [{ ...agent, ...patch }], models: [] }));
    await expect(fetchCatalog('s', signal)).rejects.toThrow('invalid agent catalog');
  }
  transport.mockResolvedValueOnce(Response.json({ error: 'Catalog refused' }, { status: 403 }));
  await expect(fetchCatalog('s', signal)).rejects.toThrow('Catalog refused');
  transport.mockResolvedValueOnce(Response.json({ runId: '' }));
  await expect(launchAgent('s', { agent: 'reviewer', task: '', fork: false })).rejects.toThrow('invalid run ID');
  transport.mockResolvedValueOnce(Response.json({ error: 'Launch refused' }, { status: 403 }));
  await expect(launchAgent('s', { agent: 'reviewer', task: '', fork: false })).rejects.toThrow('Launch refused');
  transport.mockResolvedValueOnce(Response.json({ state: 'bad', message: 'bad' }));
  await expect(steerRun('s', 'r', 'guide')).rejects.toThrow('invalid steer result');
  transport.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(steerRun('s', 'r', 'guide')).rejects.toThrow('Guidance could not be sent');
  transport.mockResolvedValueOnce(Response.json({ error: 'Stop refused' }, { status: 403 }));
  await expect(stopRun('s', 'r')).rejects.toThrow('Stop is unconfirmed');
  transport.mockClear();
});

describe('native Activity contribution identity', () => {
  it('keeps its group, slot and package identity on the strict native target', async () => {
    const packageDir = fileURLToPath(new URL('../../', import.meta.url));
    const graph = scanExtensions({ packageDir });
    const target = resolveTarget(graph, 'native');
    expect(target.contributions.every(({ entry }) => entry.platform === 'native')).toBe(true);
    const source = renderNativeEntry(target, {
      packageName: '@agimon-ai/po-team',
      pluginId: 'subagents',
      root: 'src/extensions',
      entryDir: 'generated',
    });
    expect(source).toContain('activity.agents');
    expect(source).toContain('slot/open-run.native');
    expect(source).toContain('fill/Subagents.subagents.open-run.native');
    expect(source).toContain("name: 'agents'");
    expect(source).toContain("id: 'subagents'");
  });
});

it('launches, steers and stops through the bounded native transport, and reconciles activity', async () => {
  const { launchAgent, steerRun } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/catalog.native');
  const { requestRunStop, subagentRunsChannel, subagents, activityRuns } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore.native');
  const { nativeApiTransport } = await import('@agimon-ai/po-core/native');
  expect(await launchAgent('s', { agent: 'reviewer', task: 'Check it', fork: false })).toBe('r');
  expect(await steerRun('s', 'r', 'Focus on tests')).toEqual({ state: 'delivered', message: 'Delivered' });
  subagents.reset();
  subagentRunsChannel.apply('s', subagentRunsChannel.parse({ runs: [{ runId: 'r', state: 'running' }] })!);
  await requestRunStop('s', 'r');
  expect(subagents.select(subagents.store.state, 's').stopRequested).toEqual(['r']);
  expect(vi.mocked(nativeApiTransport).mock.calls.map(([url]) => url)).toEqual([
    '/api/workspaces/w/sessions/s/plugins/team/run',
    '/api/workspaces/w/sessions/s/plugins/team/steer',
    '/api/workspaces/w/sessions/s/plugins/team/stop',
  ]);
  subagentRunsChannel.apply('s', subagentRunsChannel.parse({ runs: [{ runId: 'r', state: 'done' }] })!);
  expect(activityRuns(subagents.select(subagents.store.state, 's'))).toEqual([]);
  expect(subagents.select(subagents.store.state, 's').stopRequested).toEqual([]);
  subagents.reset();
});
