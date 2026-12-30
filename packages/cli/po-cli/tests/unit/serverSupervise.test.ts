import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { superviseServer } from '../../src/cli/server/supervise';

const directories: string[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(body: string, restart = { backoffMs: [5], crashLoopLimit: 2, crashLoopWindowMs: 60_000 }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-supervise-'));
  directories.push(directory);
  const entry = path.join(directory, 'server.mjs');
  const log = path.join(directory, 'launches');
  fs.writeFileSync(
    entry,
    `import fs from 'node:fs';
const log = process.env.LAUNCH_LOG;
const launches = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length : 0;
fs.appendFileSync(log, JSON.stringify({ flag: process.env.PO_SERVER_SUPERVISED, args: process.argv.slice(2), execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS, connected: process.connected, cwd: process.cwd() }) + '\\n');
${body}`,
  );
  const controller = new AbortController();
  controllers.push(controller);
  const notices: string[] = [];
  return {
    controller,
    notices,
    launches: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    run: (environment: NodeJS.ProcessEnv = {}, execArgv: readonly string[] = []) =>
      superviseServer({
        entry,
        args: ['--web', '7533', '--', 'agent argument'],
        environment: { ...process.env, NODE_OPTIONS: undefined, ...environment, LAUNCH_LOG: log },
        execArgv,
        restart,
        signal: controller.signal,
        notice: (message) => notices.push(message),
      }),
  };
}

async function until(probe: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

describe('direct server supervision', () => {
  it('recycles with the same arguments, environment, working directory and IPC ownership', async () => {
    const server = fixture('process.exit(launches === 0 ? 75 : 0);');
    expect(await server.run()).toBe(0);
    expect(server.launches()).toHaveLength(2);
    for (const launch of server.launches()) {
      expect(JSON.parse(launch)).toEqual({
        flag: '1',
        args: ['--web', '7533', '--', 'agent argument'],
        execArgv: ['--max-old-space-size=10240'],
        connected: true,
        cwd: process.cwd(),
      });
    }
  });

  it('puts the default heap before other Node flags without rewriting NODE_OPTIONS', async () => {
    const server = fixture('process.exit(0);');
    expect(await server.run({ NODE_OPTIONS: '--trace-warnings' }, ['--use-system-ca'])).toBe(0);
    expect(JSON.parse(server.launches()[0]!)).toMatchObject({
      execArgv: ['--max-old-space-size=10240', '--use-system-ca'],
      nodeOptions: '--trace-warnings',
    });
  });

  it.each(['--max-old-space-size=2048', '--max_old_space_size=2048', '--max-old_space-size=2048'])(
    'honours NODE_OPTIONS heap setting %s',
    async (flag) => {
      const server = fixture('process.exit(0);');
      expect(await server.run({ NODE_OPTIONS: `--trace-warnings ${flag}` })).toBe(0);
      expect(JSON.parse(server.launches()[0]!)).toMatchObject({
        execArgv: [],
        nodeOptions: `--trace-warnings ${flag}`,
      });
    },
  );

  it.each(['--max-old-space-size=2048', '--max_old_space_size=2048', '--max-old_space-size=2048'])(
    'honours forwarded execArgv heap setting %s',
    async (flag) => {
      const server = fixture('process.exit(0);');
      expect(await server.run({}, ['--use-system-ca', flag])).toBe(0);
      expect(JSON.parse(server.launches()[0]!)).toMatchObject({ execArgv: ['--use-system-ca', flag] });
    },
  );

  it('preserves a clean exit without restarting', async () => {
    const server = fixture('process.exit(0);');
    expect(await server.run()).toBe(0);
    expect(server.launches()).toHaveLength(1);
  });

  it('bounds crash restarts and preserves the last failure code', async () => {
    const server = fixture('process.exit(7);');
    expect(await server.run()).toBe(7);
    expect(server.launches()).toHaveLength(3);
    expect(server.notices.at(-1)).toContain('not restarting');
  });

  it('restarts an unexpected signal exit and returns its signal status on exhaustion', async () => {
    const server = fixture("process.kill(process.pid, 'SIGKILL');");
    expect(await server.run()).toBe(137);
    expect(server.launches()).toHaveLength(3);
  });

  it('forwards shutdown and waits for the child without restarting', async () => {
    const server = fixture("process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);");
    const running = server.run();
    await until(() => server.launches().length === 1);
    // The fixture writes its launch record immediately before installing the handler.
    await new Promise((resolve) => setTimeout(resolve, 30));
    server.controller.abort();
    expect(await running).toBe(0);
    expect(server.launches()).toHaveLength(1);
  });

  it('cancels a pending backoff on shutdown', async () => {
    const server = fixture('process.exit(1);', {
      backoffMs: [60_000],
      crashLoopLimit: 2,
      crashLoopWindowMs: 60_000,
    });
    const running = server.run();
    await until(() => server.notices.length > 0);
    server.controller.abort();
    expect(await running).toBe(0);
    expect(server.launches()).toHaveLength(1);
  });

  it('does not start if already stopped', async () => {
    const server = fixture('process.exit(1);');
    server.controller.abort();
    expect(await server.run()).toBe(0);
    expect(server.launches()).toHaveLength(0);
  });

  it('registers and disposes the host disconnect listener', async () => {
    const dispose = vi.fn();
    let onDisconnect: (() => void) | undefined;
    const spy = vi.spyOn(cliHost.hostProcess, 'onDisconnect').mockImplementation((callback) => {
      onDisconnect = callback;
      return dispose;
    });
    try {
      const server = fixture("process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);");
      const running = server.run();
      await until(() => server.launches().length === 1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 30));
      onDisconnect!();
      expect(await running).toBe(0);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(server.launches()).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});
