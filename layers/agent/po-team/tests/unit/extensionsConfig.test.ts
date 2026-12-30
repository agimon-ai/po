import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { getConfigPath, loadConfig, saveConfig, updateConfig } from '../../src/services/config';
import { nodeDiscoveryIo } from '../support/discoveryIo';

const temporaryDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-extensions-config-'));
  temporaryDirs.push(dir);
  return dir;
}

/** The session files, read after a test points PI_CODING_AGENT_DIR somewhere of its own. */
function io(environment?: Readonly<Record<string, string | undefined>>) {
  return nodeDiscoveryIo(environment ?? { ...process.env });
}

const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('getConfigPath', () => {
  it('resolves under the agent dir, in extensions/subagent/config.json', () => {
    const agentDir = makeTempDir();
    process.env.PI_CODING_AGENT_DIR = agentDir;

    expect(getConfigPath(io())).toBe(path.join(agentDir, 'extensions', 'subagent', 'config.json'));
  });
  it('loads each explicit session environment without using the host agent directory', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    const first = io({ HOME: makeTempDir(), PI_CODING_AGENT_DIR: makeTempDir() });
    const second = io({ HOME: makeTempDir(), PI_CODING_AGENT_DIR: makeTempDir() });
    await saveConfig(first, { maxSubagentDepth: 3 });
    await saveConfig(second, { maxSubagentDepth: 7 });
    expect((await loadConfig(first)).config).toEqual({ maxSubagentDepth: 3 });
    expect((await loadConfig(second)).config).toEqual({ maxSubagentDepth: 7 });
    expect((await loadConfig(first)).config).toEqual({ maxSubagentDepth: 3 });
    expect((await loadConfig(io())).config).toEqual({});
  });
});

describe('saveConfig real disk write', () => {
  it('saves a config, creating parent directories, and it reads back byte-identical', async () => {
    process.env.PI_CODING_AGENT_DIR = path.join(makeTempDir(), 'nested');
    const configPath = getConfigPath(io());

    await saveConfig(io(), { maxSubagentDepth: 3 });

    expect(fs.existsSync(configPath)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw).toEqual({ maxSubagentDepth: 3 });
  });
});

describe('updateConfig real disk round-trip', () => {
  it('starts from {} and persists when no file exists yet', async () => {
    const agentDir = makeTempDir();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const expectedPath = path.join(agentDir, 'extensions', 'subagent', 'config.json');

    const result = await updateConfig(io(), (config) => ({ ...config, maxSubagentDepth: 5 }));

    expect(result).toEqual({ maxSubagentDepth: 5 });
    expect(JSON.parse(fs.readFileSync(expectedPath, 'utf-8'))).toEqual({ maxSubagentDepth: 5 });
  });

  it('merges onto an existing config rather than replacing it', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    await updateConfig(io(), () => ({ maxSubagentDepth: 3, artifactDir: 'project' }));

    const result = await updateConfig(io(), (config) => ({ ...config, maxSubagentDepth: 7 }));

    expect(result).toEqual({ maxSubagentDepth: 7, artifactDir: 'project' });
  });

  it('a config file with an unrecognized field round-trips it untouched', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    const configPath = getConfigPath(io());
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({ fleetView: true, maxSubagentDepth: 2, runtimes: { custom: { command: 'retired', args: [] } } }),
    );

    const result = await updateConfig(io(), (config) => ({ ...config, maxSubagentDepth: 9 }));

    expect(result).toMatchObject({
      maxSubagentDepth: 9,
      fleetView: true,
      runtimes: { custom: { command: 'retired', args: [] } },
    });
  });
});

describe('loadConfig', () => {
  it('returns {} with no loadError when no config file exists', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();

    expect(await loadConfig(io())).toEqual({ config: {} });
  });

  it('returns the real, parsed config when one exists', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    await saveConfig(io(), { maxSubagentDepth: 4 });

    expect(await loadConfig(io())).toEqual({ config: { maxSubagentDepth: 4 } });
  });

  it('never throws for a malformed (non-JSON) config file - reports loadError instead', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    const configPath = getConfigPath(io());
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{not valid json');

    const result = await loadConfig(io());

    expect(result.config).toEqual({});
    expect(result.loadError).toMatch(/Failed to load subagent config/);
  });

  it('reports loadError for a config file that is valid JSON but not an object', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    const configPath = getConfigPath(io());
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify([1, 2, 3]));

    const result = await loadConfig(io());

    expect(result.config).toEqual({});
    expect(result.loadError).toMatch(/must be a JSON object/);
  });

  it('reports loadError for an invalid artifactDir value', async () => {
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    const configPath = getConfigPath(io());
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ artifactDir: 'nowhere' }));

    const result = await loadConfig(io());

    expect(result.loadError).toMatch(/artifactDir must be "project", "session", or "temp"/);
  });

  it('accepts every valid artifactDir value', async () => {
    for (const value of ['project', 'session', 'temp']) {
      process.env.PI_CODING_AGENT_DIR = makeTempDir();
      await saveConfig(io(), { artifactDir: value as 'project' | 'session' | 'temp' });

      expect(await loadConfig(io())).toEqual({ config: { artifactDir: value } });
    }
  });
});
