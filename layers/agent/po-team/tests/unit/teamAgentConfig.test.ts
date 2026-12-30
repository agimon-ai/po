import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  createPoConfigService,
  readHarnessState,
  replacePoConfigContext,
  type PoConfigContext,
} from '@agimon-ai/po-config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TeamAgentConfigService } from '../../src/services/teamAgentConfig';
import { createTeamCatalog } from '../../src/services/workspaceEngine';
import { testPath } from '../support/testPath';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(catalog = createTeamCatalog()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-agent-config-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  fs.mkdirSync(repo);
  const modesPath = path.join(home, '.po', 'presets.yaml');
  fs.writeFileSync(
    modesPath,
    `layers:
  team:
    packages:
      - name: '@agimon-ai/po-team'
        config:
          models:
            - model: openai-codex/gpt-6.1-sol
              thinking: medium
          excludeTools: [ask_user_question, subagent]
`,
  );
  const snapshot: PoConfigContext = {
    harness: {
      ...readHarnessState({}, undefined, testPath),
      root: repo,
      preset: 'test',
      domains: [],
      layers: ['team'],
    },
    settings: {
      projectTrust: 'ask',
      modes: { planning: { subagents: { model: 'openai-codex/gpt-6.1-sol', thinking: 'high' } } },
    },
    requiresRelaunch: false,
  };
  const service = new TeamAgentConfigService(
    {
      path: testPath,
      fs: createNodePlatform().env(root),
      environment: {},
      homeDirectory: home,
    },
    catalog,
  );
  return { root, home, repo, modesPath, snapshot, service };
}

describe('TeamAgentConfigService', () => {
  it('isolates concurrent presets, failed parsing and unbinding on a shared catalog', async () => {
    const catalog = createTeamCatalog();
    const left = fixture(catalog);
    const right = fixture(catalog);
    const unbind = left.service.bind(() => left.snapshot);
    right.service.bind(() => right.snapshot);
    const preset = fs.readFileSync(left.modesPath, 'utf8');
    fs.writeFileSync(left.modesPath, preset.replace('excludeTools:', 'unsupported:'));
    await Promise.all([
      expect(left.service.current()).rejects.toThrow('unsupported'),
      expect(right.service.current()).resolves.toMatchObject({
        path: right.modesPath,
        excludeTools: ['ask_user_question', 'subagent'],
      }),
    ]);
    fs.writeFileSync(left.modesPath, preset.replace('ask_user_question, subagent', 'shell'));
    expect((await left.service.current()).excludeTools).toEqual(['shell']);
    unbind();
    expect(await left.service.currentOrUndefined()).toBeUndefined();
    expect((await right.service.current()).excludeTools).toEqual(['ask_user_question', 'subagent']);
  });

  it('uses injected home, root, layers and planning, ignoring process environment', async () => {
    const { root, modesPath, snapshot, service } = fixture();
    vi.stubEnv('HOME', path.join(root, 'wrong-home'));
    vi.stubEnv('PO_ROOT', path.join(root, 'wrong-root'));
    vi.stubEnv('PO_LAYERS', 'wrong-layer');
    service.bind(() => snapshot);
    expect(await service.current()).toEqual({
      models: undefined,
      thinking: undefined,
      excludeTools: ['ask_user_question', 'subagent'],
      planningSubagents: { model: 'openai-codex/gpt-6.1-sol', thinking: 'high' },
      path: modesPath,
    });
  });

  it('loads a relative local Team package using its manifest name and declaring config path', async () => {
    const { root, modesPath, snapshot, service } = fixture();
    const packageRoot = path.join(root, 'layers', 'agent', 'po-team');
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-team' }));
    fs.writeFileSync(
      modesPath,
      fs.readFileSync(modesPath, 'utf8').replace('@agimon-ai/po-team', '../../layers/agent/po-team'),
    );
    service.bind(() => snapshot);
    expect(await service.current()).toEqual({
      models: undefined,
      thinking: undefined,
      excludeTools: ['ask_user_question', 'subagent'],
      planningSubagents: { model: 'openai-codex/gpt-6.1-sol', thinking: 'high' },
      path: modesPath,
    });
  });

  it('uses the last selected configuration source when a repository overrides global policy', async () => {
    const { repo, snapshot, service } = fixture();
    const modesPath = path.join(repo, '.po', 'presets.yaml');
    fs.mkdirSync(path.dirname(modesPath), { recursive: true });
    fs.writeFileSync(
      modesPath,
      'layers:\n  override:\n    packages:\n      - name: "@agimon-ai/po-team"\n        config:\n          models: [{ model: openai/override, thinking: high }]\n',
    );
    service.bind(() => ({ ...snapshot, harness: { ...snapshot.harness, layers: ['team', 'override'] } }));
    expect(await service.current()).toMatchObject({
      models: undefined,
      thinking: undefined,
      excludeTools: ['ask_user_question', 'subagent'],
      path: modesPath,
    });
  });

  it('shares one promise per snapshot and reloads when the config service replaces it', async () => {
    const { snapshot, service, modesPath } = fixture();
    const config = createPoConfigService(snapshot, 'test-config');
    const unbind = service.bind(() => config.getSnapshot());
    try {
      const first = service.current();
      expect(service.current()).toBe(first);
      const value = await first;
      fs.writeFileSync(modesPath, 'layers:\n  team: {}\n');
      expect(await service.current()).toBe(value);
      replacePoConfigContext(config, { ...snapshot, settings: { projectTrust: 'ask' } });
      const next = service.current();
      expect(next).not.toBe(first);
      expect(await next).toMatchObject({ models: undefined, planningSubagents: undefined });
    } finally {
      unbind();
    }
  });

  it('clears rejected loads so the same snapshot can retry', async () => {
    const { snapshot, service, modesPath } = fixture();
    service.bind(() => snapshot);
    fs.writeFileSync(
      modesPath,
      'layers:\n  team:\n    packages:\n      - name: "@agimon-ai/po-team"\n        config: { models: [] }\n',
    );
    const first = service.current();
    await expect(first).rejects.toThrow('models must be a non-empty array');
    fs.writeFileSync(modesPath, 'layers:\n  team: {}\n');
    const second = service.current();
    expect(second).not.toBe(first);
    await expect(second).resolves.toMatchObject({ models: undefined });
  });

  it('prefers config.yaml models and adds excluded tools to the layer policy', async () => {
    const { snapshot, service } = fixture();
    const defaults = {
      model: 'new/model',
      thinking: 'low' as const,
      fallbackModels: ['new/fallback:high'],
      excludeTools: ['bash', 'subagent'],
    };
    service.bind(() => ({ ...snapshot, settings: { ...snapshot.settings, subagents: defaults } }));
    expect(await service.current()).toMatchObject({
      models: ['new/model', 'new/fallback:high'],
      thinking: 'low',
      excludeTools: ['ask_user_question', 'subagent', 'bash'],
      defaults,
      path: 'config.yaml',
    });
  });

  it('does not inherit legacy package models when only fallbackModels is configured', async () => {
    const { snapshot, service } = fixture();
    service.bind(() => ({ ...snapshot, settings: { ...snapshot.settings, subagents: { fallbackModels: [] } } }));
    expect((await service.current()).models).toEqual([]);
  });

  it('uses config.yaml even when there is no harness root', async () => {
    const { snapshot, service } = fixture();
    service.bind(() => ({
      ...snapshot,
      harness: { ...snapshot.harness, root: undefined },
      settings: { ...snapshot.settings, subagents: { model: 'rootless/model', excludeTools: ['write'] } },
    }));
    expect(await service.current()).toMatchObject({ models: ['rootless/model'], excludeTools: ['write'] });
  });

  it('is retryably unavailable before binding and after cleanup', async () => {
    const { snapshot, service } = fixture();
    await expect(service.current()).rejects.toMatchObject({ code: 'runtime_unavailable', retryable: true });
    await expect(service.currentOrUndefined()).resolves.toBeUndefined();
    const unbind = service.bind(() => snapshot);
    await expect(service.currentOrUndefined()).resolves.toMatchObject({
      excludeTools: ['ask_user_question', 'subagent'],
    });
    unbind();
    await expect(service.current()).rejects.toMatchObject({ code: 'runtime_unavailable', retryable: true });
    await expect(service.currentOrUndefined()).resolves.toBeUndefined();
  });

  it('does not inherit legacy preset thinking when subagents.model names a tier without explicit thinking', async () => {
    const { snapshot, service } = fixture();
    service.bind(() => ({
      ...snapshot,
      settings: { ...snapshot.settings, subagents: { model: 'fast', fallbackModels: ['p/fallback'] } },
    }));
    expect(await service.current()).toMatchObject({
      models: ['fast', 'p/fallback'],
      thinking: undefined,
      path: 'config.yaml',
    });

    service.bind(() => ({
      ...snapshot,
      settings: { ...snapshot.settings, subagents: { model: 'fast', thinking: 'high' } },
    }));
    expect(await service.current()).toMatchObject({
      models: ['fast'],
      thinking: 'high',
      path: 'config.yaml',
    });
  });
});
