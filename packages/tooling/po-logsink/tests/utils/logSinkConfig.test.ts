import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeLogSinkConfigHost, LOG_SINK_GLOBAL_DB_PATH } from '../../src/bin/nodeHost.js';
import { resolveLogSinkInstance as resolvePublicLogSinkInstance } from '../../src/index.js';
import {
  resolveLogSinkConfigPath,
  resolveLogSinkEnvironment,
  resolveLogSinkInstance,
} from '../../src/utils/logSinkConfig.js';

const configHost = createNodeLogSinkConfigHost();

describe('logSinkConfig', () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'logsink-config-'));
    configPath = path.join(tempDir, '.logsink.yaml');
    await writeFile(path.join(tempDir, '.git'), 'gitdir: elsewhere');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    { scope: 'global', env: { NODE_ENV: 'production' }, expected: 'development' },
    { scope: 'global', env: { NODE_ENV: 'test' }, expected: 'development' },
    { scope: 'local', env: { NODE_ENV: 'production' }, expected: 'production' },
    { scope: 'local', env: {}, expected: 'development' },
    { scope: 'local', env: { NODE_ENV: '' }, expected: 'development' },
  ] as const)('resolves $scope registry environment as $expected with $env', ({ scope, env, expected }) => {
    expect(resolveLogSinkEnvironment(scope, env)).toBe(expected);
  });

  it('selects the global instance for exact registered service names', async () => {
    await writeFile(
      configPath,
      [
        'global:',
        '  port: 4318',
        '  services:',
        '    - "@agimon-ai/po-workflow"',
        '    - "@agimon-ai/browse-tool"',
        '',
      ].join('\n'),
    );

    const result = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/po-workflow',
      workspaceRoot: tempDir,
    });

    expect(result.scope).toBe('global');
    expect(result.port).toBe(4318);
    expect(result.dbPath).toBe(path.join(homedir(), '.po-logsink', 'global', 'session.db'));
    expect(result.dbPath).toBe(LOG_SINK_GLOBAL_DB_PATH);
    expect(result.repositoryPath).toBe(path.join(homedir(), '.log-sink-mcp', 'global'));
    expect(result.processRepositoryPath).toBe(tempDir);
  });

  it.each(['@agimon-ai/log-sink-mcp', '@agimon-ai/po-logsink'])(
    'keeps the renamed sink on the global instance registered as %s',
    async (registeredPackage) => {
      await writeFile(configPath, ['global:', '  services:', `    - "${registeredPackage}"`, ''].join('\n'));
      const result = resolveLogSinkInstance({
        configPath,
        env: {},
        host: configHost,
        packageName: '@agimon-ai/po-logsink',
        workspaceRoot: tempDir,
      });
      expect(result.scope).toBe('global');
      expect(result.dbPath).toBe(LOG_SINK_GLOBAL_DB_PATH);
      expect(result.repositoryPath).toBe(path.join(homedir(), '.log-sink-mcp', 'global'));
    },
  );

  it('defaults unregistered names to the local workspace instance', async () => {
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'));

    const result = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/application',
      workspaceRoot: tempDir,
    });

    expect(result.scope).toBe('local');
    expect(result.dbPath).toBe(path.join(tmpdir(), 'po-logsink', path.basename(tempDir), 'session.db'));
    expect(result.repositoryPath).toBe(tempDir);
    expect(result.processRepositoryPath).toBe(tempDir);
  });

  it('isolates global client processes by workspace while sharing the HTTP instance', async () => {
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/log-sink-mcp"', ''].join('\n'));

    const first = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/log-sink-mcp',
      workspaceRoot: '/repo/first-worktree',
    });
    const second = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/log-sink-mcp',
      workspaceRoot: '/repo/second-worktree',
    });
    const duplicateFirst = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/log-sink-mcp',
      workspaceRoot: '/repo/first-worktree',
    });

    expect(first.repositoryPath).toBe(second.repositoryPath);
    expect(first.processRepositoryPath).toBe(path.resolve('/repo/first-worktree'));
    expect(second.processRepositoryPath).toBe(path.resolve('/repo/second-worktree'));
    expect(duplicateFirst.processRepositoryPath).toBe(first.processRepositoryPath);
  });

  it('leaves the global preferred port undefined when global.port is omitted', async () => {
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'));

    const result = resolveLogSinkInstance({
      configPath,
      env: {},
      host: configHost,
      packageName: '@agimon-ai/po-workflow',
      workspaceRoot: tempDir,
    });

    expect(result.scope).toBe('global');
    expect(result.port).toBeUndefined();
  });

  it('uses the nearest .logsink.yaml before falling back to home config', async () => {
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'));

    expect(resolveLogSinkConfigPath({ cwd: path.join(tempDir, 'packages', 'app'), env: {}, host: configHost })).toBe(
      configPath,
    );
  });

  it('uses PROJECT_PATH as the client workspace when cwd belongs to the launcher', async () => {
    await writeFile(path.join(tempDir, '.git'), 'gitdir: elsewhere');
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/log-sink-mcp"', ''].join('\n'));

    const result = resolveLogSinkInstance({
      configPath,
      env: { PROJECT_PATH: tempDir } as NodeJS.ProcessEnv,
      host: configHost,
      packageName: '@agimon-ai/log-sink-mcp',
    });

    expect(result.processRepositoryPath).toBe(tempDir);
  });

  it.each([
    { scope: 'local', packageName: '@agimon-ai/po-workflow' },
    { scope: 'global', packageName: '@agimon-ai/application' },
  ] as const)('supports LOG_SINK_INSTANCE=$scope as an operational override', async ({ scope, packageName }) => {
    await writeFile(configPath, ['global:', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'));

    const result = resolveLogSinkInstance({
      configPath,
      env: { LOG_SINK_INSTANCE: scope },
      host: configHost,
      packageName,
      workspaceRoot: tempDir,
    });

    expect(result.scope).toBe(scope);
  });

  it('rejects malformed service lists', async () => {
    await writeFile(configPath, ['global:', '  services: workflow-mcp', ''].join('\n'));

    expect(() =>
      resolveLogSinkInstance({
        configPath,
        env: {},
        host: configHost,
        packageName: '@agimon-ai/po-workflow',
        workspaceRoot: tempDir,
      }),
    ).toThrow(/global\.services/);
  });

  it('requires options.host on the internal utility while the public entrypoint supplies the Node host synchronously', async () => {
    await writeFile(
      configPath,
      ['global:', '  port: 4319', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'),
    );

    expect(() =>
      resolveLogSinkInstance({
        configPath,
        env: {},
        packageName: '@agimon-ai/po-workflow',
        workspaceRoot: tempDir,
      }),
    ).toThrow(/LogSinkConfigHost must be provided/);

    const result = resolvePublicLogSinkInstance({
      configPath,
      env: {},
      packageName: '@agimon-ai/po-workflow',
      workspaceRoot: tempDir,
    });

    expect(result.scope).toBe('global');
    expect(result.port).toBe(4319);
    expect(result.dbPath).toBe(LOG_SINK_GLOBAL_DB_PATH);
  });
});
