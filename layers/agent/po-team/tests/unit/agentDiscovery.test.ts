import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import type { DiscoveryIo } from '../../src/services/agentProjectRoot';
import { testPath } from '../support/testPath';

function discoveryIo(): DiscoveryIo {
  const homeDirectory = process.env.HOME ?? os.tmpdir();
  return {
    fs: createNodePlatform().env(homeDirectory),
    context: BACKGROUND_CONTEXT,
    environment: { ...process.env },
    homeDirectory,
    path: testPath,
    configDirName: '.pi',
  };
}

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveSubagentLaunchContract } from '../../src/exports';
import { AgentDiscoveryService, mergeAgentsForScope } from '../../src/services/agentDiscovery';
import { EXTRA_AGENT_DIRS_ENV } from '../../src/services/agentLoader';
import { resetConfigDirNameCache } from '../../src/services/codingAgentHost';
import type { AgentConfig } from '../../src/types/agent';

const CONFIG_DIR_NAME = '.pi';

/**
 * A service whose TTL and clock are under the test's control.
 *
 * The seams are protected members rather than constructor arguments, so a subclass
 * is the intended way to vary them.
 */
let team: import('../../src/services/teamAgentConfig').TeamAgentConfig | undefined;

class TestableDiscoveryService extends AgentDiscoveryService {
  constructor() {
    super(discoveryIo(), { currentOrUndefined: async () => team });
  }
  public currentTime = 1_000_000;
  /** How many times the uncached read actually ran. */
  public loadCount = 0;
  protected override readonly ttlMs: number = 5_000;

  protected override now(): number {
    return this.currentTime;
  }

  protected override async load(
    cwd: string,
    scope: Parameters<AgentDiscoveryService['discover']>[1],
    config?: import('../../src/services/teamAgentConfig').TeamAgentConfig,
  ) {
    this.loadCount++;
    return super.load(cwd, scope, config);
  }

  advance(ms: number): void {
    this.currentTime += ms;
  }
}

const temporaryDirs: string[] = [];
const originalEnv = { ...process.env };

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-discovery-'));
  temporaryDirs.push(dir);
  return dir;
}

/** A project root, recognised by its config directory. */
function makeProject(): { root: string; agentsDir: string } {
  const root = makeTempDir();
  const agentsDir = path.join(root, CONFIG_DIR_NAME, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  return { root, agentsDir };
}

/**
 * Write an agent file.
 *
 * Both `name` and `description` are required by the loader; a file missing
 * either is treated as documentation rather than as an agent.
 */
function writeAgent(dir: string, name: string, frontmatter: Record<string, string> = {}): void {
  const fields = Object.entries({ name, description: `the ${name} agent`, ...frontmatter })
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${fields}\n---\n\nYou are ${name}.\n`);
}

/** Disable an agent through project settings, the only mechanism that does so. */
function writeProjectSettings(root: string, settings: Record<string, unknown>): void {
  const dir = path.join(root, CONFIG_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
}

beforeEach(() => {
  team = undefined;
  // Point every user-level lookup at a throwaway directory so no test can read
  // or write the real user config.
  const userDir = makeTempDir();
  process.env.PI_CODING_AGENT_DIR = userDir;
  delete process.env[EXTRA_AGENT_DIRS_ENV];
  resetConfigDirNameCache();
});

afterEach(() => {
  process.env = { ...originalEnv };
  resetConfigDirNameCache();
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('mergeAgentsForScope', () => {
  function agent(name: string, source: AgentConfig['source']): AgentConfig {
    return {
      name,
      description: name,
      source,
      filePath: `/${source}/${name}.md`,
      systemPrompt: '',
      systemPromptMode: 'append',
      inheritProjectContext: true,
      inheritSkills: true,
    };
  }

  it('lets a project agent shadow a user agent of the same name', () => {
    const merged = mergeAgentsForScope('both', [agent('a', 'user')], [agent('a', 'project')], []);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.source).toBe('project');
  });

  it('lets a user agent shadow a plugin agent', () => {
    const merged = mergeAgentsForScope('both', [agent('a', 'user')], [], [agent('a', 'plugin')]);
    expect(merged[0]?.source).toBe('user');
  });

  it('excludes project agents from user scope and vice versa', () => {
    const user = [agent('u', 'user')];
    const project = [agent('p', 'project')];

    expect(mergeAgentsForScope('user', user, project, []).map((entry) => entry.name)).toEqual(['u']);
    expect(mergeAgentsForScope('project', user, project, []).map((entry) => entry.name)).toEqual(['p']);
  });

  it('keeps plugin agents in every scope, since they are not user or project owned', () => {
    const plugin = [agent('builtin', 'plugin')];
    for (const scope of ['user', 'project', 'both'] as const) {
      expect(mergeAgentsForScope(scope, [], [], plugin).map((entry) => entry.name)).toContain('builtin');
    }
  });
});

describe('AgentDiscoveryService', () => {
  it('finds a project agent', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer');

    const service = new TestableDiscoveryService();
    const result = await service.discover(root, 'both');

    expect(result.agents.map((agent) => agent.name)).toEqual(['reviewer']);
    expect(result.projectAgentsDir).toBe(agentsDir);
  });

  it('returns an empty result outside any project', async () => {
    const service = new TestableDiscoveryService();
    const result = await service.discover(makeTempDir(), 'both');

    expect(result.agents).toEqual([]);
    expect(result.projectAgentsDir).toBeNull();
  });

  it('resolves a single agent by name', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer');

    const service = new TestableDiscoveryService();
    expect((await service.find(root, 'both', 'reviewer'))?.name).toBe('reviewer');
    expect(await service.find(root, 'both', 'absent')).toBeUndefined();
  });

  it('drops an agent disabled by settings', async () => {
    // `disabled` is only ever set by a settings override, never by frontmatter,
    // so this is the mechanism the filter in discovery actually serves.
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer');
    writeAgent(agentsDir, 'retired');
    writeProjectSettings(root, { subagents: { agentOverrides: { retired: { disabled: true } } } });

    const service = new TestableDiscoveryService();
    expect((await service.discover(root, 'both')).agents.map((agent) => agent.name)).toEqual(['reviewer']);
  });

  it('applies selected Team package defaults while preserving agent-specific configuration', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'inherited');
    writeAgent(agentsDir, 'declared', { model: 'own/model', fallbackModels: 'own/fallback' });
    writeAgent(agentsDir, 'overridden');
    writeProjectSettings(root, {
      subagents: {
        defaultModel: 'legacy/model',
        agentOverrides: { overridden: { model: 'override/model', fallbackModels: ['override/fallback'] } },
      },
    });

    team = { models: ['layer/model:high', 'layer/fallback:low'], excludeTools: [] };

    const agents = (await new TestableDiscoveryService().discover(root, 'both')).agents;

    expect(agents.find((agent) => agent.name === 'inherited')).toMatchObject({
      model: 'layer/model:high',
      modelSource: { type: 'packages.team.defaultModel', scope: 'package' },
    });
    expect(agents.find((agent) => agent.name === 'inherited')?.fallbackModels).toBeUndefined();
    expect(agents.find((agent) => agent.name === 'declared')).toMatchObject({
      model: 'own/model',
      fallbackModels: ['own/fallback'],
    });
    expect(agents.find((agent) => agent.name === 'overridden')).toMatchObject({
      model: 'override/model',
      fallbackModels: ['override/fallback'],
    });
    expect(agents.find((agent) => agent.name === 'overridden')?.modelSource).toBeUndefined();
  });

  it('uses config.yaml defaults over legacy settings without replacing frontmatter or per-agent overrides', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'inherited');
    writeAgent(agentsDir, 'declared', { model: 'own/model', thinking: 'low', extensions: 'own-extension' });
    writeAgent(agentsDir, 'overridden');
    writeProjectSettings(root, {
      subagents: {
        defaultModel: 'legacy/model',
        defaultThinking: 'medium',
        defaultExtensions: ['legacy-extension'],
        agentOverrides: { overridden: { model: 'override/model', thinking: 'high' } },
      },
    });
    team = {
      models: ['config/model', 'config/fallback'],
      defaults: { model: 'config/model', thinking: 'off' },
      path: 'config.yaml',
    };
    const agents = (await new TestableDiscoveryService().discover(root, 'both')).agents;
    expect(agents.find((agent) => agent.name === 'inherited')).toMatchObject({
      model: 'config/model',
      thinking: 'off',
      extensions: ['legacy-extension'],
      modelSource: { type: 'config.subagents.model', scope: 'config', path: 'config.yaml' },
    });
    expect(agents.find((agent) => agent.name === 'declared')).toMatchObject({
      model: 'own/model',
      thinking: 'low',
      extensions: ['own-extension'],
    });
    expect(agents.find((agent) => agent.name === 'overridden')).toMatchObject({
      model: 'override/model',
      thinking: 'high',
    });
  });

  it('lets a model chosen for one agent in config.yaml win over its frontmatter and the defaults', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'declared', { model: 'own/model', thinking: 'low' });
    writeAgent(agentsDir, 'plain');
    team = {
      models: ['config/model'],
      defaults: { model: 'config/model', agents: { declared: { model: 'picked/model', thinking: 'high' } } },
      path: 'config.yaml',
    };
    const agents = (await new TestableDiscoveryService().discover(root, 'both')).agents;
    expect(agents.find((agent) => agent.name === 'declared')).toMatchObject({
      model: 'picked/model',
      thinking: 'high',
      modelSource: { type: 'config.subagents.agents', scope: 'config', model: 'picked/model' },
    });
    expect(agents.find((agent) => agent.name === 'plain')).toMatchObject({ model: 'config/model' });
  });
  it('applies Team package configuration from defaults without named layers', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'worker');

    team = { models: ['default/model:high'], excludeTools: [] };

    const agents = (await new TestableDiscoveryService().discover(root, 'both')).agents;

    expect(agents[0]).toMatchObject({
      model: 'default/model:high',
      modelSource: { type: 'packages.team.defaultModel', scope: 'package' },
    });
  });
});

describe('resolveSubagentLaunchContract', () => {
  const launchHost = () => {
    const homeDirectory = makeTempDir();
    return { fs: createNodePlatform().env(homeDirectory), homeDirectory };
  };

  it('resolves relative launch paths against the admitted filesystem directory', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer');
    const result = await resolveSubagentLaunchContract({
      path: testPath,
      fs: createNodePlatform().env(root),
      homeDirectory: makeTempDir(),
      agent: 'reviewer',
      cwd: '.',
    });
    expect(result).toMatchObject({ ok: true, contract: { cwd: root } });
  });

  it('returns the resolved agent, cwd, and inherited default context', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer', { defaultContext: 'fork' });

    const result = await resolveSubagentLaunchContract({
      path: testPath,
      ...launchHost(),
      agent: 'reviewer',
      cwd: root,
    });

    expect(result).toMatchObject({
      ok: true,
      contract: { agent: { name: 'reviewer' }, cwd: root, context: 'fork' },
    });
  });

  it('rejects a cwd that is not a directory before agent discovery', async () => {
    const result = await resolveSubagentLaunchContract({
      path: testPath,
      ...launchHost(),
      agent: 'reviewer',
      cwd: path.join(makeTempDir(), 'missing'),
    });

    expect(result).toMatchObject({ ok: false, code: 'invalid_cwd' });
  });

  it('reports an agent that is unavailable in the requested scope', async () => {
    const { root } = makeProject();

    const result = await resolveSubagentLaunchContract({
      path: testPath,
      ...launchHost(),
      agent: 'absent',
      cwd: root,
      agentScope: 'project',
    });

    expect(result).toEqual({ ok: false, code: 'missing_agent', message: 'Unknown agent: absent' });
  });
});

describe('injected discovery filesystem', () => {
  it('loads a symlinked agents directory and notices target directory changes', async () => {
    const { root, agentsDir } = makeProject();
    const target = makeTempDir();
    fs.rmSync(agentsDir, { recursive: true });
    fs.symlinkSync(target, agentsDir, 'dir');
    writeAgent(target, 'first');
    const service = new TestableDiscoveryService();
    expect((await service.discover(root, 'both')).agents.map((agent) => agent.name)).toEqual(['first']);
    writeAgent(target, 'second');
    fs.utimesSync(target, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    expect((await service.discover(root, 'both')).agents.map((agent) => agent.name)).toEqual(['first', 'second']);
    expect(service.loadCount).toBe(2);
  });

  it('uses only the supplied environment for plugin and user directories', async () => {
    const root = makeTempDir();
    const actualUserDir = makeTempDir();
    const pluginDir = makeTempDir();
    writeAgent(path.join(actualUserDir, 'agents'), 'admitted-user');
    writeAgent(pluginDir, 'admitted-plugin');
    writeAgent(path.join(process.env.PI_CODING_AGENT_DIR!, 'agents'), 'process-user');
    const io = discoveryIo();
    const service = new AgentDiscoveryService({
      ...io,
      environment: { PI_CODING_AGENT_DIR: actualUserDir, [EXTRA_AGENT_DIRS_ENV]: pluginDir },
      homeDirectory: root,
    });
    expect((await service.discover(root, 'both')).agents.map((agent) => agent.name)).toEqual([
      'admitted-plugin',
      'admitted-user',
    ]);
  });
});

describe('AgentDiscoveryService caching', () => {
  it('serves repeat lookups without re-reading the filesystem', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');

    const service = new TestableDiscoveryService();
    for (let call = 0; call < 20; call++) await service.discover(root, 'both');

    // This is the whole point of the service: completion asks per keystroke,
    // and only the first ask may touch the disk.
    expect(service.loadCount).toBe(1);
  });

  it('shares one cache entry across symlinked cwd aliases', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');
    const aliasParent = makeTempDir();
    const alias = path.join(aliasParent, 'project-alias');
    fs.symlinkSync(root, alias, 'dir');

    const service = new TestableDiscoveryService();
    await service.discover(root, 'both');
    await service.discover(alias, 'both');

    expect(service.loadCount).toBe(1);
  });

  it('re-reads once the TTL has passed', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');

    const service = new TestableDiscoveryService();
    await service.discover(root, 'both');

    writeAgent(agentsDir, 'second');
    fs.utimesSync(agentsDir, new Date(1000), new Date(1000));
    service.advance(5_001);

    expect((await service.discover(root, 'both')).agents).toHaveLength(2);
  });

  it('re-reads immediately when the directory fingerprint changes', async () => {
    // An added file moves the directory mtime, which is the cheap signal that
    // catches the common case well before the TTL would.
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');

    const service = new TestableDiscoveryService();
    await service.discover(root, 'both');

    writeAgent(agentsDir, 'second');
    fs.utimesSync(agentsDir, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));

    expect((await service.discover(root, 'both')).agents).toHaveLength(2);
  });

  it('re-reads immediately when the active layer selection changes', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'worker');

    team = { models: ['model/first:high'], excludeTools: [] };
    const service = new TestableDiscoveryService();

    expect((await service.discover(root, 'both')).agents[0]?.model).toBe('model/first:high');
    team = { models: ['model/second:low'], excludeTools: [] };
    expect((await service.discover(root, 'both')).agents[0]?.model).toBe('model/second:low');
    expect(service.loadCount).toBe(2);
  });

  it('re-reads when the AgentConfig value changes', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'worker');
    team = { models: ['model/first'], excludeTools: [] };
    const service = new TestableDiscoveryService();

    expect((await service.discover(root, 'both')).agents[0]?.model).toBe('model/first');
    team = { models: ['model/second'], excludeTools: [] };
    expect((await service.discover(root, 'both')).agents[0]?.model).toBe('model/second');
    expect(service.loadCount).toBe(2);
  });

  it('invalidate makes a new agent visible at once', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');

    const service = new TestableDiscoveryService();
    await service.discover(root, 'both');

    writeAgent(agentsDir, 'second');
    service.invalidate();

    expect((await service.discover(root, 'both')).agents).toHaveLength(2);
    expect(service.loadCount).toBe(2);
  });

  it('caches each scope separately', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'projectOnly');

    const service = new TestableDiscoveryService();
    expect((await service.discover(root, 'user')).agents).toHaveLength(0);
    // A shared cache key would return the user-scoped miss here.
    expect((await service.discover(root, 'project')).agents).toHaveLength(1);
  });

  it('caches each working directory separately', async () => {
    const first = makeProject();
    const second = makeProject();
    writeAgent(first.agentsDir, 'alpha');
    writeAgent(second.agentsDir, 'beta');

    const service = new TestableDiscoveryService();
    expect((await service.discover(first.root, 'both')).agents.map((a) => a.name)).toEqual(['alpha']);
    expect((await service.discover(second.root, 'both')).agents.map((a) => a.name)).toEqual(['beta']);
  });

  it('does not share cached state between instances', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'first');

    const first = new TestableDiscoveryService();
    await first.discover(root, 'both');

    writeAgent(agentsDir, 'second');

    // A fresh instance must do its own read. If this sees one agent, the cache
    // has escaped to module scope, which is the thing this rewrite removed.
    const fresh = new TestableDiscoveryService();
    expect((await fresh.discover(root, 'both')).agents).toHaveLength(2);
    expect(fresh.loadCount).toBe(1);
  });

  it('hands out a result the caller cannot corrupt', async () => {
    const { root, agentsDir } = makeProject();
    writeAgent(agentsDir, 'reviewer');

    const service = new TestableDiscoveryService();
    const first = await service.discover(root, 'both');
    first.agents.length = 0;

    // A caller that sorts or splices in place must not affect later readers.
    expect((await service.discover(root, 'both')).agents).toHaveLength(1);
  });
});

it('shares concurrent discovery reads without sharing mutable arrays', async () => {
  const { root } = makeProject();
  const service = new TestableDiscoveryService();
  const results = await Promise.all(Array.from({ length: 12 }, () => service.discover(root, 'both')));
  expect(service.loadCount).toBe(1);
  expect(new Set(results.map((result) => result.agents)).size).toBe(12);
});
