import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { terminalSocketPath as admittedTerminalSocketPath } from '../../../src/services/NativeTerminalService/terminalSocket';
import { NativeTerminalService } from '../../../src/services/workflowHost/nativeTerminal';
import {
  connectNativeTerminal,
  serveNativeTerminal,
  type TerminalSocketServer,
} from '../../../src/services/workflowHost/terminalSocket';
const terminalSocketPath = (workspace: string, runKey: string) =>
  admittedTerminalSocketPath(workspace, runKey, tmpdir());
import { type RmuxTerminalClient, type RmuxTerminalPane } from '../../../src/services/NativeTerminalService/types';

const UNIX_SOCKET_PATH_LIMIT = 104;
const servers: TerminalSocketServer[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function rmuxHarness() {
  let screen = '';
  const written: string[] = [];
  const resizes: Array<{ width: number; height: number }> = [];
  const pane: RmuxTerminalPane = {
    captureText: async () => screen,
    sendText: async (data) => {
      written.push(data);
    },
    resize: async (size) => {
      resizes.push(size);
    },
  };
  const client: RmuxTerminalClient = {
    listSessions: vi.fn(async () => []),
    capabilities: async () => ({}),
    cmd: async (...args) => {
      if (args[0] === 'display-message') return new Promise<{ stdout: string }>(() => undefined);
      return { stdout: args[0] === 'new-session' ? '99\n' : '' };
    },
    session: () => ({ pane: () => pane, kill: async () => undefined }),
  };
  return {
    client,
    written,
    resizes,
    show: (data: string) => {
      screen = data;
    },
  };
}

async function hosted() {
  const directory = mkdtempSync(join(tmpdir(), 'wf-socket-'));
  directories.push(directory);
  const rmux = rmuxHarness();
  const platform = createNodePlatform({ homeDirectory: directory, temporaryDirectory: directory });
  const service = new NativeTerminalService(
    {
      cwd: directory,
      environment: {},
      homeDirectory: directory,
      temporaryDirectory: directory,
      fs: platform.env(directory),
      path: platform.path,
      hostRuntime: platform.hostRuntime,
      hostProcess: platform.hostProcess,
      hostNetwork: platform.hostNetwork,
      hostTerminal: platform.hostTerminal,
      moduleLoader: platform.moduleLoader,
    },
    { createClient: async () => rmux.client },
  );
  await service.spawn({ command: 'run.sh', args: [], cwd: '/repo', env: {}, runKey: 'auth-run' });
  const socketPath = join(directory, 'terminal.sock');
  const server = await serveNativeTerminal({
    service,
    runKey: 'auth-run',
    socketPath,
    hostNetwork: platform.hostNetwork,
  });
  servers.push(server);
  return { rmux, service, socketPath, client: connectNativeTerminal(undefined, undefined, platform.hostNetwork) };
}

describe('terminalSocketPath', () => {
  it('stays inside what a unix socket path may be, however long the run key is', () => {
    const socketPath = terminalSocketPath(
      'a-very-long-workspace-name-'.repeat(4),
      'and-an-even-longer-run-key-'.repeat(4),
    );
    expect(socketPath.length).toBeLessThan(UNIX_SOCKET_PATH_LIMIT);
  });

  it('falls back to the host temp dir when the admitted root is a long per-session directory', () => {
    const sessionRoot = join(
      tmpdir(),
      'po-2202559af0ad774bcb3bef30',
      'sessions',
      '7b2ceddb-8709-4efb-b46c-bb50bac6d585',
    );
    const socketPath = admittedTerminalSocketPath('workflow-step-pane', 'step-id', sessionRoot, tmpdir());
    expect(Buffer.byteLength(socketPath)).toBeLessThan(UNIX_SOCKET_PATH_LIMIT);
    expect(socketPath.startsWith(sessionRoot)).toBe(false);
  });
  it('counts UTF-8 bytes and keeps the exact socket digest in the admitted fallback', () => {
    const digest = '7922e605909f17788ed46401';
    const root = `/${'é'.repeat(23)}`;
    expect(admittedTerminalSocketPath('repo', 'run-a', root, '/short')).toBe(
      join(root, 'workflow-mcp-terminals', `${digest}.sock`),
    );
    expect(admittedTerminalSocketPath('repo', 'run-a', `${root}é`, '/short')).toBe(
      join('/short', `workflow-mcp-${digest}.sock`),
    );
  });
  it('fits a session directory when the host has no shorter TMPDIR', () => {
    const root = '/tmp/po-47f14bf321b69252ab787780/sessions/6212e790-f5bf-4b9a-a5cb-2001604d609b';
    const socket = admittedTerminalSocketPath('repo', 'run-a', root);
    expect(socket).toBe(join(root, `${Buffer.from('7922e605909f17788ed46401', 'hex').toString('base64url')}.sock`));
    expect(Buffer.byteLength(socket)).toBeLessThan(UNIX_SOCKET_PATH_LIMIT);
  });
  it('gives one run one path, and two runs two', () => {
    expect(terminalSocketPath('repo', 'run-a')).toBe(terminalSocketPath('repo', 'run-a'));
    expect(terminalSocketPath('repo', 'run-a')).not.toBe(terminalSocketPath('repo', 'run-b'));
  });
});

describe('serving an RMUX-hosted run over its socket', () => {
  it('answers another process with the run screen', async () => {
    const { rmux, socketPath, client } = await hosted();
    rmux.show('building…\n');
    expect(await client.snapshot(socketPath, {})).toContain('building…');
  });

  it('carries keystrokes back to the run', async () => {
    const { rmux, socketPath, client } = await hosted();
    await client.write(socketPath, 'y\r');
    expect(rmux.written).toEqual(['y\r']);
  });

  it('resizes the run to the reader viewport', async () => {
    const { rmux, socketPath, client } = await hosted();
    await client.resize(socketPath, 100, 30);
    expect(rmux.resizes.at(-1)).toEqual({ width: 100, height: 30 });
  });

  it('keeps one viewer across many requests', async () => {
    const { service, socketPath, client } = await hosted();
    await client.snapshot(socketPath, {});
    await client.snapshot(socketPath, {});
    expect(service.viewerCount('auth-run')).toBe(1);
  });

  it('trims the screen to the lines the reader asked for', async () => {
    const { rmux, socketPath, client } = await hosted();
    rmux.show('one\ntwo\nthree\n');
    expect(await client.snapshot(socketPath, { lines: 2 })).toHaveLength(2);
  });

  it('lets go of its viewer when the host closes the socket', async () => {
    const { service, socketPath, client } = await hosted();
    await client.snapshot(socketPath, {});
    await servers.splice(0)[0]?.close();
    expect(service.viewerCount('auth-run')).toBe(0);
  });

  it('reports a run that is not there rather than hanging', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wf-socket-'));
    directories.push(directory);
    await expect(connectNativeTerminal().snapshot(join(directory, 'missing.sock'), {})).rejects.toThrow();
  });
});
