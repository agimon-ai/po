import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { translateMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentDiscoveryService } from '../../src/services/agentDiscovery';
import type { DiscoveryIo } from '../../src/services/agentProjectRoot';
import { createTeamConfig } from '../../src/services/teamConfig';
import {
  createTeamConfigApproval,
  createTeamConfigNamespace,
  TEAM_CONFIG_APPROVAL,
} from '../../src/services/teamConfigNamespace';
import { testPath } from '../support/testPath';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-config-home-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-config-repo-'));
  temporary.push(home, workspace);
  const io: DiscoveryIo = {
    fs: createNodePlatform().env(home),
    context: BACKGROUND_CONTEXT,
    environment: { HOME: home, PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent') },
    homeDirectory: home,
    path: testPath,
    configDirName: '.pi',
  };
  const discovery = new AgentDiscoveryService(io);
  const hostConfig = createHostConfigService(io);
  const workspaceConfig = createWorkspaceConfigService({ ...io, workspaceRoot: workspace });
  const config = createTeamConfig({
    hostConfig: () => hostConfig,
    workspaceConfig: () => workspaceConfig,
    io,
    discovery,
    cwd: workspace,
    workspaceRoot: workspace,
    effective: async () => ({ defaults: { model: 'a/default' } }),
    // Signed in to the default only, so the reviewer's own model is a mismatch on this host.
    availableModels: async () => [{ provider: 'a', id: 'default', fullId: 'a/default' }],
  });
  return { home, workspace, config, hostConfig, workspaceConfig, io };
}

const reviewer = '---\nname: reviewer\ndescription: Reviews diffs\nmodel: a/one\n---\n\nReview the diff.\n';

describe('teamConfig', () => {
  it('saves, lists, configures and removes an agent through the injected filesystem', async () => {
    const { home, workspace, config } = setup();

    const saved = await config.saveAgent({ scope: 'workspace', name: 'reviewer', content: reviewer });
    expect(saved).toEqual({
      scope: 'workspace',
      name: 'reviewer',
      path: path.join(workspace, '.pi', 'agents', 'reviewer.md'),
      visible: true,
    });
    expect((await config.agents()).find((agent) => agent.name === 'reviewer')).toMatchObject({
      source: 'project',
      editable: true,
      model: 'a/one',
      modelFrom: 'agent file',
      available: false,
    });

    const written = await config.setAgentModel({ scope: 'host', agent: 'reviewer', model: 'b/two', thinking: 'high' });
    expect(written).toMatchObject({
      scope: 'host',
      values: { agents: { reviewer: { model: 'b/two', thinking: 'high' } } },
      appliesTo: 'new sessions',
    });
    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toContain('reviewer');
    await config.setAgentModel({ scope: 'host', agent: 'reviewer', model: null, thinking: null });
    expect((await config.settings()).host.values).toEqual({});
    expect((await config.settings()).effective).toEqual({ model: 'a/default' });

    const hostBefore = fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8');
    expect(
      await config.setAgentModel({ scope: 'global', agent: 'reviewer', model: 'c/three', thinking: null }),
    ).toEqual({
      scope: 'global',
      applied: false,
      yaml: 'subagents:\n  agents:\n    reviewer:\n      model: c/three\n',
      remove: ['subagents.agents.reviewer.thinking'],
      where: expect.stringContaining('signed in'),
    });
    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toBe(hostBefore);
    expect(fs.existsSync(path.join(workspace, '.po', 'config.yaml'))).toBe(false);
    await expect(config.setDefaults({ scope: 'workspace', thinking: 'loud' })).rejects.toThrow(/thinking must be/);

    expect(await config.removeAgent({ scope: 'workspace', name: 'reviewer' })).toMatchObject({ visible: false });
    expect(fs.existsSync(saved.path)).toBe(false);
  });

  it('refuses a file whose frontmatter does not match before writing anything', async () => {
    const { workspace, config } = setup();
    await expect(config.saveAgent({ scope: 'workspace', name: 'scout', content: reviewer })).rejects.toThrow(
      /name: scout/,
    );
    await expect(config.saveAgent({ scope: 'workspace', name: 'Bad Name', content: reviewer })).rejects.toThrow(
      /lowercase/,
    );
    expect(fs.existsSync(path.join(workspace, '.pi'))).toBe(false);
  });
});

describe('teamConfig namespace', () => {
  const run = (caller: 'main' | 'child', sessionId = 'session-1') => ({
    sessionId,
    caller,
    signal: new AbortController().signal,
    onDispose: () => {},
  });

  it('uses saved sources for approval without replacing live defaults or opening config files', async () => {
    const { config, io, hostConfig, workspaceConfig } = setup();
    const blocked = vi.spyOn(io.fs, 'readTextFile').mockRejectedValue(new Error('no plugin reads'));
    vi.spyOn(hostConfig, 'read').mockResolvedValue({
      path: hostConfig.path,
      text: undefined,
      settings: { projectTrust: 'ask', subagents: { model: 'saved/one' } },
    });
    vi.spyOn(workspaceConfig, 'read').mockResolvedValue({
      path: workspaceConfig.path,
      text: undefined,
      settings: { projectTrust: 'ask' },
    });
    const merged = vi
      .spyOn(workspaceConfig, 'merged')
      .mockResolvedValue({ projectTrust: 'ask', subagents: { model: 'saved/one' } });
    expect(await config.settings()).toMatchObject({
      effective: { model: 'a/default' },
      host: { values: { model: 'saved/one' } },
    });
    await review(config, 'setDefaults', { scope: 'workspace', model: null });
    expect(merged).toHaveBeenCalledWith({ scope: 'workspace', text: expect.stringContaining('subagents') });
    expect(blocked).not.toHaveBeenCalled();
  });
  async function review(config: ReturnType<typeof createTeamConfig>, member: string, input: unknown) {
    const policy = createTeamConfigNamespace({ sessionId: 'session-1', config, assertAvailable: () => {} }).approval![
      member
    ]!;
    const args = await policy.resolve!([input]);
    return { args, description: await policy.describe(args[0]) };
  }

  it('reviews the exact normalized file, replacement status and removal successor', async () => {
    const { config } = setup();
    const input = { scope: 'workspace', name: 'reviewer', content: reviewer.slice(0, -1) };
    const first = await review(config, 'saveAgent', input);
    expect(first.description).toMatchObject({
      source: 'Team',
      content: reviewer,
      details: expect.arrayContaining([
        { label: 'Name', value: 'reviewer' },
        { label: 'Scope', value: 'workspace' },
        { label: 'Replaces existing file', value: 'No' },
      ]),
    });
    const saved = await config.saveAgent(first.args[0]);
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(first.description.content);
    expect((await review(config, 'saveAgent', input)).description.details).toContainEqual({
      label: 'Replaces existing file',
      value: 'Yes',
    });
    const user = await config.saveAgent({ ...input, scope: 'user' });
    const removed = await review(config, 'removeAgent', input);
    expect(removed.description).toMatchObject({
      source: 'Team',
      details: expect.arrayContaining([
        { label: 'Name', value: 'reviewer' },
        { label: 'Scope', value: 'workspace' },
        { label: 'Definition afterwards', value: `user: ${user.path}` },
      ]),
    });
    expect(fs.existsSync(saved.path)).toBe(true);
    await config.removeAgent(removed.args[0]);
    expect(
      (await review(config, 'removeAgent', { scope: 'user', name: 'reviewer' })).description.details,
    ).toContainEqual({ label: 'Definition afterwards', value: 'None' });
  });

  it('rejects invalid files and files exceeding the content limit after adding the newline', async () => {
    const { config } = setup();
    const input = { scope: 'workspace', name: 'reviewer', content: reviewer };
    await expect(review(config, 'saveAgent', { ...input, name: 'scout' })).rejects.toThrow(/name: scout/);
    await expect(
      review(config, 'saveAgent', { ...input, content: reviewer + 'x'.repeat(65_536 - reviewer.length) }),
    ).rejects.toThrow(/65536/);
    const exact = reviewer + 'x'.repeat(65_535 - reviewer.length) + '\n';
    expect((await review(config, 'saveAgent', { ...input, content: exact })).description.content).toBe(exact);
  });

  it('reviews validated setting changes and inherited values after clears without writing', async () => {
    const { config } = setup();
    await config.setDefaults({ scope: 'host', model: 'a/host', thinking: 'high' });
    await config.setDefaults({
      scope: 'workspace',
      model: 'a/workspace',
      fallbackModels: ['a/fallback'],
      excludeTools: ['bash'],
    });
    const defaults = await review(config, 'setDefaults', {
      scope: 'workspace',
      model: null,
      thinking: 'low',
      fallbackModels: [' b/two ', 'b/two'],
      excludeTools: null,
    });
    expect(defaults.args[0]).toMatchObject({ fallbackModels: ['b/two'] });
    expect(defaults.description).toMatchObject({
      source: 'Team',
      details: expect.arrayContaining([
        { label: 'model', value: 'a/workspace → cleared; inherits a/host' },
        { label: 'thinking', value: 'not set → low' },
        { label: 'fallbackModels', value: 'a/fallback → b/two' },
        { label: 'excludeTools', value: expect.stringContaining('bash → cleared;') },
      ]),
    });
    expect((await config.settings()).workspace?.values.model).toBe('a/workspace');
    await config.setAgentModel({ scope: 'host', agent: 'reviewer', model: 'a/host-agent' });
    await config.setAgentModel({ scope: 'workspace', agent: 'reviewer', model: 'a/local', thinking: 'high' });
    const agent = await review(config, 'setAgentModel', {
      scope: 'workspace',
      agent: 'reviewer',
      model: null,
      thinking: null,
    });
    expect(agent.description.details).toEqual(
      expect.arrayContaining([
        { label: 'Agent', value: 'reviewer' },
        { label: 'model', value: 'a/local → cleared; inherits a/host-agent' },
        { label: 'thinking', value: expect.stringContaining('high → cleared; inherits') },
      ]),
    );
    await expect(review(config, 'setDefaults', { scope: 'host', model: { secret: 'invalid' } })).rejects.toThrow(
      /model must be/,
    );
    await expect(review(config, 'setDefaults', { scope: 'host', thinking: 'loud' })).rejects.toThrow(
      /thinking must be/,
    );
    await expect(review(config, 'setAgentModel', { scope: 'host', agent: 'bad name', model: 'a/one' })).rejects.toThrow(
      /agent must be/,
    );
    const normalized = await review(config, 'setAgentModel', { scope: 'host', agent: 'reviewer', model: ' b/two ' });
    expect(normalized.args[0]).toMatchObject({ model: 'b/two' });
    expect(normalized.description.details).toContainEqual({ label: 'model', value: 'a/host-agent → b/two' });
  });

  it('names the agent file value inherited on clear and keeps long changes in content', async () => {
    const { config } = setup();
    await config.saveAgent({ scope: 'workspace', name: 'reviewer', content: reviewer });
    await config.setAgentModel({ scope: 'workspace', agent: 'reviewer', model: 'a/custom' });
    const cleared = await review(config, 'setAgentModel', { scope: 'workspace', agent: 'reviewer', model: null });
    expect(cleared.description.details).toContainEqual({ label: 'model', value: 'a/custom → cleared; inherits a/one' });
    const models = Array.from({ length: 10 }, (_, index) => `provider/model-${index}-${'x'.repeat(50)}`);
    const long = await review(config, 'setDefaults', { scope: 'workspace', fallbackModels: models });
    expect(long.description.content).toBe(`fallbackModels: not set → ${models.join(', ')}`);
    expect(long.description.details!.every((row) => row.value.length <= 300)).toBe(true);
    expect(long.description.details!.length).toBeLessThanOrEqual(12);
  });

  it('declares every member, gates writes on the person and the main agent, and refuses other sessions', async () => {
    const { config } = setup();
    const namespace = createTeamConfigNamespace({ sessionId: 'session-1', config, assertAvailable: () => {} });
    for (const caller of ['main', 'child'] as const)
      assertCodemodeContract({
        namespace,
        run: run(caller),
        examples: `
          const agents = await teamConfig.agents();
          agents[0].editable;
          (await teamConfig.agent({name: agents[0].name})).content;
          (await teamConfig.settings()).effective.fallbackModels;
          const change = await teamConfig.setDefaults({scope:'global', model:null});
          if (change.scope === 'global') change.yaml;
          else change.values.model;
          // @ts-expect-error plugin agents are read-only
          teamConfig.removeAgent({scope:'plugin', name:'worker'});
        `,
      });
    const members = namespace.bind(run('main'));
    for (const name of Object.keys(members)) expect(namespace.declarations).toContain(`${name}(`);
    expect(Object.keys(namespace.approval ?? {}).sort()).toEqual(
      ['removeAgent', 'saveAgent', 'setAgentModel', 'setDefaults'].sort(),
    );
    expect(TEAM_CONFIG_APPROVAL.saveAgent!.requirement).toBe('human');
    expect(TEAM_CONFIG_APPROVAL.setAgentModel!.applies!({ scope: 'global' })).toBe(false);
    expect(TEAM_CONFIG_APPROVAL.setAgentModel!.applies!({ scope: 'host' })).toBe(true);
    expect(() => namespace.bind(run('main', 'other'))).toThrow(/another session/);

    const child = namespace.bind(run('child')) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(child.setDefaults!({ scope: 'host', model: 'a/one' })).rejects.toThrow(/main agent/);
    await expect(child.agents!()).resolves.toEqual([]);
  });
});

it('renders approval chrome in the admitted language without translating the approved file', async () => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMessage(
      {
        'zh-CN': {
          'team.approval.source': '团队',
          'team.approval.saveTitle': '保存 {scope} 代理“{name}”',
          'team.approval.saveSummary': '{reach}。将写入下方的完整代理文件。',
          'team.approval.userReach': '你打开的所有工作区中的子代理都可使用它',
        },
      },
      'zh-CN',
      key,
      fallback,
      vars,
    );
  const policy = createTeamConfigApproval(t).saveAgent!;
  const input = {
    scope: 'user',
    name: 'helper',
    content: '---\nname: helper\ndescription: Exact English\n---\nKeep this exact.\n',
  };
  const approved = await policy.describe!(input);
  expect(approved.source).toBe('团队');
  expect(approved.title).toBe('保存 user 代理“helper”');
  expect(approved.summary).toContain('完整代理文件');
  expect(approved.content).toBe(input.content);
  expect(await policy.resolve!([input])).toEqual([input]);
});
