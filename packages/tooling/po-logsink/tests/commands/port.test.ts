import { existsSync, readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPortMock = vi.hoisted(() => vi.fn());

vi.mock('@agimon-ai/po-registry-client/node', () => ({
  createNodeRegistryClient: () => ({
    request: async (op: string, body: unknown) => {
      if (op !== 'lease/lookup') throw new Error(op);
      const result = await getPortMock(body);
      return { lease: result.success ? { port: result.port, processLeaseId: 'daemon', pid: 100 } : null };
    },
  }),
}));

import { createNodeLogSinkConfigHost } from '../../src/bin/nodeHost.js';
import { executePortCommand, portCommand } from '../../src/commands/port.js';

const configHost = createNodeLogSinkConfigHost();

describe('portCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('has the expected command name', () => {
    expect(portCommand.name()).toBe('port');
  });

  it('prints the registered global endpoint', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    getPortMock.mockResolvedValue({
      success: true,
      port: 4123,
      record: { host: '127.0.0.1' },
    });

    const exitCode = await executePortCommand(
      { instance: 'global', healthCheck: false, host: configHost },
      { stdout, stderr },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toHaveBeenCalledWith('global: http://127.0.0.1:4123 (port 4123)');
    expect(stderr).not.toHaveBeenCalled();
  });

  it('supports --global as an alias for --instance global', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    getPortMock.mockResolvedValue({
      success: true,
      port: 4123,
      record: { host: '127.0.0.1' },
    });

    const exitCode = await executePortCommand(
      { global: true, healthCheck: false, host: configHost },
      { stdout, stderr },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toHaveBeenCalledWith('global: http://127.0.0.1:4123 (port 4123)');
    expect(stderr).not.toHaveBeenCalled();
  });

  it('rejects conflicting global and local instance flags', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();

    const exitCode = await executePortCommand(
      { global: true, instance: 'local', healthCheck: false, host: configHost },
      { stdout, stderr },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(
      'Error resolving log-sink port: Use either --global or --instance local, not both',
    );
  });

  it('prints both local and global status with --all', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    getPortMock.mockImplementation(async ({ resourceKey }) => ({
      success: true,
      port: resourceKey === 'global' ? 4001 : 3001,
    }));
    const exitCode = await executePortCommand({ all: true, healthCheck: false, host: configHost }, { stdout, stderr });

    expect(exitCode).toBe(0);
    expect(stdout).toHaveBeenCalledWith(
      ['local: http://127.0.0.1:3001 (port 3001)', 'global: http://127.0.0.1:4001 (port 4001)'].join('\n'),
    );
  });

  it('returns a non-zero exit code when no selected instance is registered', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    getPortMock.mockResolvedValue({ success: false });

    const exitCode = await executePortCommand(
      { instance: 'local', healthCheck: false, host: configHost },
      { stdout, stderr },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toHaveBeenCalledWith('local: not registered');
  });
});

describe('retired logsink commands unavailable', () => {
  it('removes the claude-hook adapter and registration, keeping collector commands', () => {
    expect(existsSync(new URL('../../src/commands/claude-hook.ts', import.meta.url))).toBe(false);
    const entry = readFileSync(new URL('../../src/cli.ts', import.meta.url), 'utf8');
    expect(entry).not.toContain('claudeHookCommand');
    expect(entry).toContain('program.addCommand(httpServeCommand)');
    expect(entry).toContain('program.addCommand(mcpServeCommand)');
  });
});
