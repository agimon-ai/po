import { describe, expect, it, vi } from 'vitest';

import {
  type AgentModelsConfig,
  agentRows,
  draftEdits,
  loadAgentModels,
  runsOn,
  saveAgentModels,
  settingsRoutes,
} from '../../src/extensions/(frontend)/_lib/agentModels';

const available = ['a/one', 'b/two'];
const models = available.map((value) => ({ value, label: value, group: value.split('/')[0] }));

const config = (values: AgentModelsConfig['values']): AgentModelsConfig => ({
  repoRoot: '/repo',
  values,
  hashes: { host: 'host-hash', repository: 'repo-hash' },
});

describe('agent models page logic', () => {
  it('takes the agent setting, then its file, then the Team defaults, skipping models this machine lacks', () => {
    expect(runsOn({ setting: 'a/one', file: 'b/two', defaults: [], available })).toEqual({
      model: 'a/one',
      from: 'agent setting',
    });
    expect(runsOn({ setting: 'x/missing', file: 'b/two', defaults: [], available })).toEqual({
      model: 'b/two',
      from: 'agent file',
    });
    expect(runsOn({ setting: 'x/missing', defaults: ['y/missing', 'a/one:high'], available })).toEqual({
      model: 'a/one:high',
      from: 'team default',
    });
    expect(runsOn({ setting: 'x/missing', defaults: [], available })).toBeUndefined();
    // A machine that cannot list its models checks nothing.
    expect(runsOn({ setting: 'x/any', defaults: [], available: [] })).toEqual({
      model: 'x/any',
      from: 'agent setting',
    });
  });

  it('understands tier names in agent settings, files and Team defaults', () => {
    expect(runsOn({ setting: 'fast', file: 'b/two', defaults: [], available })).toEqual({
      model: 'Fast tier',
      from: 'agent setting',
    });
    expect(runsOn({ setting: 'STRONG', defaults: [], available })).toEqual({
      model: 'Strong tier',
      from: 'agent setting',
    });
    expect(runsOn({ setting: 'x/missing', defaults: ['standard', 'a/one'], available })).toEqual({
      model: 'Standard tier',
      from: 'team default',
    });
    expect(runsOn({ file: 'fast', defaults: ['a/one'], available })).toEqual({
      model: 'Fast tier',
      from: 'agent file',
    });
  });

  it('builds rows: set here, inherited from host at repository scope, and a plugin name with no file', () => {
    const rows = agentRows(
      [
        { name: 'reviewer', description: 'Reviews', model: 'x/missing' },
        { name: 'scout', description: 'Maps' },
        { name: 'po-debugger', description: '' },
      ],
      config({
        'subagents.model': { value: 'x/gone', origin: 'host' },
        'subagents.fallbackModels': { value: 'y/gone, b/two', origin: 'host' },
        'subagents.agents.reviewer.model': { value: 'a/one', origin: 'repository' },
        'subagents.agents.reviewer.thinking': { value: 'high', origin: 'repository' },
        'subagents.agents.scout.model': { value: 'b/two', origin: 'host' },
      }),
      'repository',
      models,
    );
    expect(rows).toEqual([
      {
        name: 'reviewer',
        description: 'Reviews',
        runsOn: { model: 'a/one', from: 'agent setting' },
        here: { model: 'a/one', thinking: 'high' },
      },
      { name: 'scout', description: 'Maps', runsOn: { model: 'b/two', from: 'agent setting' }, fromHost: true },
      {
        name: 'po-debugger',
        description: 'Loaded by a plugin or domain when a session starts.',
        runsOn: { model: 'b/two', from: 'team default' },
      },
    ]);
  });

  it('turns drafts into one edit per key, null clearing', () => {
    expect(draftEdits({ reviewer: { model: 'a/one', thinking: null }, scout: {} })).toEqual([
      { keyPath: ['subagents', 'agents', 'reviewer', 'model'], value: 'a/one' },
      { keyPath: ['subagents', 'agents', 'reviewer', 'thinking'], value: null },
    ]);
  });

  it('loads from the workspace mount and asks the host for signed-in models', async () => {
    const calls: string[] = [];
    const request = vi.fn(async (input: string) => {
      calls.push(input);
      if (input === settingsRoutes('w/1').agents)
        return Response.json({ agents: [{ name: 'pkg.scout', description: 'Maps' }] });
      if (input === '/api/plugins/po/models') return Response.json({ models });
      return Response.json(config({}));
    });
    const loaded = await loadAgentModels(request, 'w/1');
    expect(loaded.agents).toEqual([{ name: 'pkg.scout', description: 'Maps' }]);
    expect(loaded.models).toEqual(models);
    // Not `team`: sessions mount workspace routes beside the runs API, which owns that base.
    expect(calls[0]).toBe('/api/workspaces/w%2F1/plugins/team-settings/agents');
    expect(calls[1]).toContain('/api/workspaces/w%2F1/settings?key=subagents.model');
    expect(calls[1]).toContain(
      `keyPath=${encodeURIComponent(JSON.stringify(['subagents', 'agents', 'pkg.scout', 'thinking']))}`,
    );
    expect(calls[2]).toBe('/api/plugins/po/models');

    const failing = vi.fn(async () => Response.json({ error: 'Not signed in.' }, { status: 401 }));
    await expect(loadAgentModels(failing, undefined)).rejects.toThrow('Not signed in.');
  });

  it('saves every draft with the file hash it read, and reports a changed file as stale', async () => {
    const write = vi.fn(async (_input: string, _init?: RequestInit) => Response.json({}));
    const drafts = { reviewer: { model: 'a/one' } };
    expect(await saveAgentModels(write, undefined, { config: config({}), scope: 'host', drafts })).toEqual({
      ok: true,
    });
    expect(write.mock.calls[0]?.[0]).toBe('/api/settings/value');
    expect(JSON.parse(write.mock.calls[0]?.[1]?.body as string)).toEqual({
      repoRoot: '/repo',
      scope: 'host',
      edits: [{ keyPath: ['subagents', 'agents', 'reviewer', 'model'], value: 'a/one' }],
      expectedHash: 'host-hash',
    });

    const stale = vi.fn(async () =>
      Response.json({ error: 'The config changed since it was read.', hash: 'new' }, { status: 409 }),
    );
    expect(await saveAgentModels(stale, 'w1', { config: config({}), scope: 'repository', drafts })).toEqual({
      ok: false,
      stale: true,
      error: 'The config changed since it was read.',
    });

    const scopeConflict = vi.fn(async () =>
      Response.json({ error: 'This key cannot be set at this scope.' }, { status: 409 }),
    );
    expect(await saveAgentModels(scopeConflict, 'w1', { config: config({}), scope: 'repository', drafts })).toEqual({
      ok: false,
      stale: false,
      error: 'This key cannot be set at this scope.',
    });
  });
});
