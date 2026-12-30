import fs from 'node:fs';
import os from 'node:os';

import { HARNESS_STATE_KEYS } from '@agimon-ai/po-config/harnessState';
import { resetHarnessStore } from '@agimon-ai/po-config/harnessStore';
import type { PoHarnessContext } from '@agimon-ai/po-config/types';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyDomains } from '../../src/services/applyDomains';

const platform = createNodePlatform();
const path = platform.path;
const testHost = () => ({
  fs: platform.env(state.temporaryDirectory!),
  environment: process.env,
  homeDirectory: os.homedir(),
  pid: process.pid,
  temporaryDirectory: state.temporaryDirectory!,
});

const collectResources = vi.hoisted(() => vi.fn());
const resolveMcpAllowlistAsync = vi.hoisted(() => vi.fn(async () => ({ servers: ['figma'] })));

vi.mock('@agimon-ai/po-config/domains', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/domains')>()),
  resolvePluginEntriesAsync: vi.fn(async () => []),
  resolveSharedSkillsAsync: vi.fn(async () => false),
}));
vi.mock('../../src/services/mcpFilter', () => ({ resolveMcpAllowlistAsync }));
vi.mock('../../src/services/pluginMaterializer', () => ({
  materializePluginEntries: vi.fn(async () => []),
}));
vi.mock('../../src/services/resourceCollector', () => ({ collectResources }));

let state: PoHarnessContext;

beforeEach(() => {
  state = {
    root: '/repo',
    preset: 'copilot',
    temporaryDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'po-domain-apply-')),
    domains: ['engineering'],
    layers: [],
    profileEnvironment: {},
    skillDirectories: [],
    agentDirectories: [],
    additionalDirectories: [],
    childExtensions: [],
    pluginDirectories: [],
    allowProtectedWrites: false,
    agents: true,
    mcp: true,
  };
});

afterEach(() => {
  for (const key of Object.values(HARNESS_STATE_KEYS)) delete process.env[key];
  delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
  delete process.env.PI_SUBAGENT_EXTRA_SKILL_DIRS;
  resetHarnessStore();
  vi.clearAllMocks();
  if (state.temporaryDirectory) fs.rmSync(state.temporaryDirectory, { recursive: true, force: true });
});

describe('applyDomains', () => {
  it('uses the injected Windows delimiter for subagent directories', async () => {
    const windows = { ...path, sep: '\\' };
    collectResources.mockResolvedValueOnce({
      skillDirectories: ['C:\\skills', 'D:\\skills'],
      agentDirectories: ['C:\\agents', 'D:\\agents'],
    });
    await applyDomains([], state, undefined, windows, testHost());
    expect(collectResources).toHaveBeenCalledWith('/repo', [], expect.objectContaining({ path: windows }));
    expect(process.env.PI_SUBAGENT_EXTRA_SKILL_DIRS).toBe('C:\\skills;D:\\skills');
    expect(process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS).toBe('C:\\agents;D:\\agents');
  });

  it('refreshes the generated path and complete live-session projection together', async () => {
    collectResources.mockResolvedValue({
      temporaryDirectory: '/run/session',
      skillDirectories: ['/run/session/skills'],
      skillCount: 1,
      agentCount: 0,
      agentDirectories: ['/run/session/agents'],
      mcpConfigPath: '/run/session/mcp.json',
      mcpProjection: {
        version: 1,
        enabled: true,
        fingerprint: 'projection-design',
        repoRoot: '/repo',
        stagingDirectory: '/run/session',
        generatedConfigPath: '/run/session/mcp.json',
        sources: [],
        allowlist: { servers: ['figma'] },
      },
      pluginMcpSources: [],
      pluginMcpConfigPaths: ['/repo/plugins/design/.mcp.json'],
      cleanup: vi.fn(async () => undefined),
    });

    const updated = await applyDomains(['design'], state, undefined, path, testHost());

    expect(updated.domains).toEqual(['design']);
    expect(updated.skillDirectories).toEqual(['/run/session/skills']);
    expect(updated.agentDirectories).toEqual(['/run/session/agents']);
    expect(process.env[HARNESS_STATE_KEYS.mcpConfigPath]).toBe('/run/session/mcp.json');
    expect(updated.mcpProjection?.fingerprint).toBe('projection-design');
    // Subagents inherit the same selection through the environment, since they
    // are launched as child processes rather than from this session's state.
    expect(process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS).toBe('/run/session/agents');
    expect(process.env.PI_SUBAGENT_EXTRA_SKILL_DIRS).toBe('/run/session/skills');
  });

  it('keeps the layer-owned MCP factory but clears server projection when disabled', async () => {
    collectResources.mockResolvedValue({
      temporaryDirectory: '/run/session',
      skillDirectories: [],
      skillCount: 0,
      agentCount: 0,
      agentDirectories: [],
      mcpProjection: {
        version: 1,
        enabled: false,
        fingerprint: 'disabled',
        repoRoot: '/repo',
        stagingDirectory: '/run/session',
        sources: [],
      },
      pluginMcpSources: [],
      pluginMcpConfigPaths: [],
      cleanup: vi.fn(async () => undefined),
    });

    const updated = await applyDomains(['design'], { ...state, mcp: false }, undefined, path, testHost());

    expect(collectResources).toHaveBeenCalledWith('/repo', [], expect.objectContaining({ mcp: false }));
    expect(updated.mcpProjection?.enabled).toBe(false);
  });

  it('stages a candidate generation without overwriting the active one', async () => {
    collectResources.mockResolvedValue({
      temporaryDirectory: '/run/session',
      skillDirectories: [],
      skillCount: 0,
      agentCount: 0,
      agentDirectories: [],
      mcpProjection: {
        version: 1,
        enabled: true,
        fingerprint: 'empty',
        repoRoot: '/repo',
        stagingDirectory: '/run/session',
        sources: [],
      },
      pluginMcpSources: [],
      pluginMcpConfigPaths: [],
      cleanup: vi.fn(async () => undefined),
    });

    await applyDomains([], state, undefined, path, testHost());

    const options = collectResources.mock.calls[0]?.[2] as { temporaryDirectory: string; sharedSkills: boolean };
    expect(options.sharedSkills).toBe(false);
    expect(path.dirname(options.temporaryDirectory)).toBe(state.temporaryDirectory);
    expect(path.basename(options.temporaryDirectory)).toMatch(/^domains-/);
  });

  it('refuses to stage without the harness paths a session must already have', async () => {
    await expect(
      applyDomains(['design'], { ...state, root: undefined }, undefined, path, testHost()),
    ).rejects.toThrow();
  });

  it('removes a failed candidate without touching the active run directory', async () => {
    collectResources.mockRejectedValueOnce(new Error('invalid candidate'));

    await expect(applyDomains(['design'], state, undefined, path, testHost())).rejects.toThrow('invalid candidate');

    expect(fs.readdirSync(state.temporaryDirectory!)).toEqual([]);
  });

  it('requires an injected pid before staging domains', async () => {
    await expect(applyDomains(['design'], state, undefined, path, { ...testHost(), pid: undefined })).rejects.toThrow(
      'applyDomains requires an injected pid; inject HostProcess.pid.',
    );
  });

  it('uses injected pid and temporaryDirectory for adopted harness state isolation', async () => {
    const hostTemporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-domain-host-tmp-'));
    try {
      const sessionEnvironment: Record<string, string | undefined> = {};
      collectResources.mockResolvedValueOnce({
        temporaryDirectory: state.temporaryDirectory!,
        skillDirectories: [],
        skillCount: 0,
        agentCount: 0,
        agentDirectories: [],
        pluginMcpSources: [],
        pluginMcpConfigPaths: [],
        cleanup: vi.fn(async () => undefined),
      });

      await applyDomains(['design'], state, undefined, path, {
        ...testHost(),
        fs: platform.env(hostTemporaryDirectory),
        environment: sessionEnvironment,
        pid: 424242,
        temporaryDirectory: hostTemporaryDirectory,
      });

      const expectedStateFile = path.join(hostTemporaryDirectory, 'po-harness', '424242.json');
      expect(sessionEnvironment.PO_STATE).toBe(expectedStateFile);
      const persisted = JSON.parse(fs.readFileSync(expectedStateFile, 'utf8')) as {
        owner: { pid: number };
        state: { domains: string[] };
      };
      expect(persisted.owner.pid).toBe(424242);
      expect(persisted.state.domains).toEqual(['design']);
    } finally {
      fs.rmSync(hostTemporaryDirectory, { recursive: true, force: true });
    }
  });
});
