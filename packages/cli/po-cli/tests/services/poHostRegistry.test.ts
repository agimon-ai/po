import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { otherPoHosts, registerPoHost, systemHostScan, type HostScan } from '../../src/composition/poHostRegistry';

const homes: string[] = [];

function createPoHome(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-host-registry-')));
  homes.push(directory);
  return path.join(directory, '.po');
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of homes.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('registerPoHost', () => {
  it('writes a host record and removes it when released', async () => {
    const poHome = createPoHome();
    const release = await registerPoHost(poHome, 4242);
    const recordPath = path.join(poHome, 'run', 'hosts', 'po-server-4242.json');

    expect(fs.existsSync(recordPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8'))).toMatchObject({ pid: 4242 });

    await release();
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('defaults to the current process pid', async () => {
    const poHome = createPoHome();
    const release = await registerPoHost(poHome);
    const recordPath = path.join(poHome, 'run', 'hosts', `po-server-${String(process.pid)}.json`);

    expect(fs.existsSync(recordPath)).toBe(true);
    await release();
    expect(fs.existsSync(recordPath)).toBe(false);
  });
});

describe('otherPoHosts', () => {
  it('finds no other host when only this process matches', async () => {
    const poHome = createPoHome();
    const self: HostScan = {
      processes: () => [{ pid: 7, command: 'node /x/po/dist/bin/cli.mjs sync' }],
      listeners: () => [],
    };

    expect(await otherPoHosts(poHome, self, 7)).toEqual({ status: 'none' });
  });

  it('counts Po processes, port listeners and live registered hosts, registered or not', async () => {
    const poHome = createPoHome();
    await registerPoHost(poHome, 55);
    await registerPoHost(poHome, 66);
    const scan: HostScan = {
      processes: () => [
        { pid: 7, command: 'node /x/po/dist/bin/cli.mjs sync' },
        { pid: 8, command: 'node /x/po/dist/bin/serve.mjs --web 7433' },
        // A host started from source: registered, but no dist entry to match.
        { pid: 55, command: 'node --import tsx src/bin/serve.ts' },
      ],
      listeners: () => [8, 9],
    };

    // 66 is registered but its process is gone, so it does not count.
    expect(await otherPoHosts(poHome, scan, 7)).toEqual({
      status: 'running',
      reason: 'other Po processes run: 8, 9, 55',
    });
  });

  it('ignores non-matching files in the hosts directory and fails closed if the directory is unreadable', async () => {
    const poHome = createPoHome();
    const hostsDir = path.join(poHome, 'run', 'hosts');
    fs.mkdirSync(hostsDir, { recursive: true });
    fs.writeFileSync(path.join(hostsDir, 'notes.txt'), 'ignore');

    const idle: HostScan = { processes: () => [], listeners: () => [] };
    expect(await otherPoHosts(poHome, idle, 7)).toEqual({ status: 'none' });

    const brokenHome = createPoHome();
    fs.mkdirSync(path.join(brokenHome, 'run'), { recursive: true });
    fs.writeFileSync(path.join(brokenHome, 'run', 'hosts'), 'not a directory');
    expect(await otherPoHosts(brokenHome, idle, 7)).toMatchObject({
      status: 'running',
      reason: expect.stringContaining('host scan failed:'),
    });
  });

  it('treats a scan that cannot run as a running host', async () => {
    const poHome = createPoHome();
    const broken: HostScan = {
      processes: () => [],
      listeners: () => {
        throw new Error('lsof missing');
      },
    };

    expect(await otherPoHosts(poHome, broken, 7)).toEqual({
      status: 'running',
      reason: 'host scan failed: lsof missing',
    });
  });

  it('stringifies non-Error scan failures', async () => {
    const poHome = createPoHome();
    const nonError: HostScan = {
      processes: () => {
        throw 'scan string error';
      },
      listeners: () => [],
    };
    expect(await otherPoHosts(poHome, nonError, 7)).toEqual({
      status: 'running',
      reason: 'host scan failed: scan string error',
    });
  });
});

describe('systemHostScan', () => {
  it('parses ps output and ignores malformed lines', () => {
    vi.spyOn(cliHost.processControl, 'execFileSyncUtf8').mockReturnValue(
      '  12 node /x/po/dist/bin/serve.mjs\nnot-a-pid line\n\n 456 /bin/zsh\n',
    );
    expect(systemHostScan.processes()).toEqual([
      { pid: 12, command: 'node /x/po/dist/bin/serve.mjs' },
      { pid: 456, command: '/bin/zsh' },
    ]);
  });

  it('parses lsof listener pids, handles exit 1 with or without stdout, and rethrows other errors', () => {
    const execSpy = vi.spyOn(cliHost.processControl, 'execFileSyncUtf8');
    execSpy.mockReturnValueOnce('12\n\n0\n-3\nabc\n34\n');
    expect(systemHostScan.listeners([7433, 7434])).toEqual([12, 34]);

    execSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('partial'), { status: 1, stdout: '56\n\n78\n' });
    });
    expect(systemHostScan.listeners([7433, 7434])).toEqual([56, 78]);

    execSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('no listeners'), { status: 1 });
    });
    expect(systemHostScan.listeners([7433])).toEqual([]);

    execSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('lsof failed'), { status: 2 });
    });
    expect(() => systemHostScan.listeners([7433])).toThrow('lsof failed');
  });
});
