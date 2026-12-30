import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { harnessRoot, loadHarnessStateAsync, updateHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { describe, expect, it } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { projectHarnessEnvironment, readHarnessState, requireHarnessPaths } from '../../src/exports/harnessState';

describe('readHarnessState', () => {
  it('parses a fully populated environment', () => {
    const state = readHarnessState({
      PO_ROOT: '/repo',
      PO_PRESET: 'marketing',
      PO_TEMP_DIR: '/tmp/run',
      PO_DOMAINS: 'marketing,analytics-lite',
      PO_LAYERS: 'guardrails,goal',
      PO_PROFILE: 'mai-sales',
      PO_PROFILE_ENV: JSON.stringify({ SALES_REGION: 'apac' }),
      PO_HOOK_GROUPS: 'guardrails',
      PO_SKILL_DIRS: ['/a', '/b'].join(path.delimiter),
      PO_CHILD_EXTENSIONS: JSON.stringify(['/extensions/persona.mjs', '/extensions/guardrails.mjs']),
      PO_PLUGIN_DIRS: ['/plugins/a', '/plugins/b'].join(path.delimiter),
      PO_PLUGIN_HOOKS: JSON.stringify([{ pluginRoot: '/p', configPath: '/p/hooks.json' }]),
      PO_MCP_CONFIG: '/tmp/run/mcp.yaml',
      PO_PERSONA_FILE: '/tmp/run/persona.md',
      PO_HOOKS_ENABLED: '0',
      PO_AGENTS_ENABLED: '0',
      PO_MCP_ENABLED: '1',
    });

    expect(state).toEqual({
      root: '/repo',
      preset: 'marketing',
      temporaryDirectory: '/tmp/run',
      domains: ['marketing', 'analytics-lite'],
      layers: ['guardrails', 'goal'],
      profile: 'mai-sales',
      profileEnvironment: { SALES_REGION: 'apac' },
      skillDirectories: ['/a', '/b'],
      agentDirectories: [],
      additionalDirectories: [],
      childExtensions: ['/extensions/persona.mjs', '/extensions/guardrails.mjs'],
      pluginDirectories: ['/plugins/a', '/plugins/b'],
      mcpConfigPath: '/tmp/run/mcp.yaml',
      personaFile: '/tmp/run/persona.md',
      agents: false,
      mcp: true,
      allowProtectedWrites: true,
    });
  });

  it('defaults an empty environment without throwing', () => {
    const state = readHarnessState({});
    expect(state.root).toBeUndefined();
    expect(state.preset).toBe('copilot');
    expect(state.domains).toEqual([]);
    expect(state.profile).toBeUndefined();
    expect(state.profileEnvironment).toEqual({});
    // Unset flags mean enabled: the launcher only ever writes '0' to disable.
    expect(state.agents).toBe(true);
    expect(state.mcp).toBe(true);
  });

  it('ignores legacy hook environment state', () => {
    const state = readHarnessState({ PO_HOOK_GROUPS: 'guardrails', PO_HOOKS_ENABLED: '0', PO_PLUGIN_HOOKS: '[]' });
    expect(state).not.toHaveProperty('hookGroups');
    expect(state).not.toHaveProperty('hooks');
    expect(state).not.toHaveProperty('pluginHooks');
  });

  it('preserves a config-driven layer name from the environment', () => {
    expect(readHarnessState({ PO_PRESET: 'review' }).preset).toBe('review');
  });

  it('survives malformed JSON state', () => {
    expect(readHarnessState({ PO_PROFILE_ENV: '{not json' }).profileEnvironment).toEqual({});
    expect(readHarnessState({ PO_CHILD_EXTENSIONS: '{not json' }).childExtensions).toEqual([]);
    expect(readHarnessState({ PO_PROFILE_ENV: '["nope"]' }).profileEnvironment).toEqual({});
    expect(readHarnessState({ PO_PROFILE_ENV: '{"OK":"yes","NO":2}' }).profileEnvironment).toEqual({
      OK: 'yes',
    });
  });

  it('drops blank entries from lists', () => {
    expect(readHarnessState({ PO_DOMAINS: 'a, ,b,' }).domains).toEqual(['a', 'b']);
  });
});

describe('projectHarnessEnvironment', () => {
  it('round-trips every field the environment still publishes', () => {
    const state = {
      root: '/repo',
      preset: 'dev',
      domains: ['development'],
      layers: ['guardrails'],
      profile: 'editor',
      skillDirectories: ['/a', '/b'],
      agents: false,
      mcp: true,
    };

    expect(readHarnessState(projectHarnessEnvironment(state, {}, cliHost.path))).toMatchObject(state);
  });

  it('keeps the two documents out of the environment a child inherits', () => {
    const environment = projectHarnessEnvironment(
      {
        root: '/repo',
        profileEnvironment: { EDITOR_MODE: 'strict' },
      },
      {},
      cliHost.path,
    );

    expect(environment).toEqual({ PO_ROOT: '/repo' });
  });

  it('writes only the fields present in the patch', () => {
    const environment = { PO_ROOT: '/repo' };
    projectHarnessEnvironment({ domains: ['marketing'] }, environment, cliHost.path);
    expect(environment).toEqual({ PO_ROOT: '/repo', PO_DOMAINS: 'marketing' });
  });

  it('deletes a key when the patch sets it to undefined', () => {
    const environment = { PO_PERSONA_FILE: '/old/persona.md' };
    projectHarnessEnvironment({ personaFile: undefined }, environment, cliHost.path);
    expect(environment).not.toHaveProperty('PO_PERSONA_FILE');
  });
});

describe('live state', () => {
  it('reads the environment for a process nobody wrote a state file for', async () => {
    const { state } = await loadHarnessStateAsync(
      cliHost.files(),
      { PO_DOMAINS: 'development' },
      BACKGROUND_CONTEXT,
      undefined,
      cliHost.path,
    );

    expect(state.domains).toEqual(['development']);
  });

  it('writes through to the environment so a spawned child sees the change', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-state-'));
    const environment: Record<string, string | undefined> = {};
    try {
      const files = cliHost.files(temporaryDirectory);
      await updateHarnessStateAsync(
        files,
        { domains: ['marketing'], layers: ['goal'] },
        environment,
        BACKGROUND_CONTEXT,
        cliHost.path,
        { pid: process.pid, temporaryDirectory },
      );
      expect(environment.PO_DOMAINS).toBe('marketing');
      const { state } = await loadHarnessStateAsync(files, environment, BACKGROUND_CONTEXT, undefined, cliHost.path);
      expect(state.layers).toEqual(['goal']);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});

describe('root accessors', () => {
  it('falls back to the cwd when lenient', () => {
    expect(harnessRoot(readHarnessState({}), process.cwd)).toBe(process.cwd());
    expect(harnessRoot(readHarnessState({ PO_ROOT: '/repo' }), process.cwd)).toBe('/repo');
  });

  it('fails loudly when strict, naming the missing variable', () => {
    expect(() => requireHarnessPaths(readHarnessState({}))).toThrow('PO_ROOT is not set');
    expect(() => requireHarnessPaths(readHarnessState({ PO_ROOT: '/repo' }))).toThrow('PO_TEMP_DIR is not set');
    expect(requireHarnessPaths(readHarnessState({ PO_ROOT: '/repo', PO_TEMP_DIR: '/tmp' }))).toEqual({
      root: '/repo',
      temporaryDirectory: '/tmp',
    });
  });
});
