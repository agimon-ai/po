import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCrashRecord } from '../../src/adapters/crashRecord';
import { createDiagnosticsLog } from '../../src/adapters/diagnosticsLog';
import {
  addCrash,
  createStartupRecovery,
  DEGRADED_RETRYING_SCREEN,
  DEGRADED_SCREEN,
  SAFE_MODE_FAILED_SCREEN,
  SAFE_MODE_OFFER_SCREEN,
  safeModeStartingScreen,
  startingScreen,
} from '../../src/services/startupRecovery';

function createHost() {
  const quit = new AbortController();
  const outcomes: ('ok' | 'fail')[] = [];
  const launches: boolean[] = [];
  let stored: number[] = [];
  const host = {
    signal: quit.signal,
    launch: vi.fn(async ({ safeMode, onServerReady }: { safeMode: boolean; onServerReady: () => void }) => {
      launches.push(safeMode);
      if (outcomes.shift() === 'fail') throw new Error('The headless server process exited.');
      onServerReady();
    }),
    stop: vi.fn(async () => {}),
    show: vi.fn(),
    openLog: vi.fn(),
    crashes: {
      record: vi.fn(async () => {
        const next = addCrash(stored, 1_000);
        stored = next.crashes;
        return next.repeated;
      }),
      clear: vi.fn(async () => {
        stored = [];
      }),
    },
    onNotice: vi.fn(),
  };
  const recovery = createStartupRecovery(host);
  const shown = () => host.show.mock.calls.map(([screen]) => screen);
  const settle = async () => {
    await recovery.running();
  };
  return { host, recovery, outcomes, launches, shown, settle, quit };
}

describe('startup recovery', () => {
  it('shows progress, then leaves the window to the cockpit', async () => {
    const { host, recovery, launches, shown } = createHost();
    await recovery.start();
    expect(shown()).toEqual([startingScreen(0), startingScreen(1)]);
    expect(launches).toEqual([false]);
    expect(host.crashes.clear).toHaveBeenCalledOnce();
    recovery.act('safe-mode');
    recovery.act('open-log');
    expect(host.launch).toHaveBeenCalledOnce();
    expect(host.openLog).not.toHaveBeenCalled();
  });

  it('retries a failed start on request, once at a time', async () => {
    const { host, recovery, outcomes, launches, shown, settle } = createHost();
    outcomes.push('fail');
    await recovery.start();
    expect(shown().at(-1)).toBe(DEGRADED_SCREEN);
    expect(host.onNotice).toHaveBeenCalledWith(expect.stringContaining('headless server process exited'));

    recovery.act('retry');
    recovery.act('retry');
    recovery.act('safe-mode');
    recovery.act('open-log');
    expect(shown().at(-1)).toBe(DEGRADED_RETRYING_SCREEN);
    expect(host.openLog).toHaveBeenCalledOnce();
    await settle();
    expect(launches).toEqual([false, false]);
  });

  it('offers Safe Mode after failures in a row, and keeps it only for this launch', async () => {
    const { host, recovery, outcomes, launches, shown, settle } = createHost();
    outcomes.push('fail', 'fail', 'fail');
    await recovery.start();
    recovery.act('retry');
    await settle();
    expect(shown().at(-1)).toBe(DEGRADED_SCREEN);
    recovery.act('retry');
    await settle();
    expect(shown().at(-1)).toBe(SAFE_MODE_OFFER_SCREEN);

    recovery.act('safe-mode');
    await settle();
    expect(launches).toEqual([false, false, false, true]);
    expect(shown().slice(-2)).toEqual([safeModeStartingScreen(0), safeModeStartingScreen(1)]);
    // The optional packages were not proven good, so the crashes still count at the next launch.
    expect(host.crashes.clear).not.toHaveBeenCalled();

    const next = createStartupRecovery(host);
    await next.start();
    expect(launches.at(-1)).toBe(false);
  });

  it('stays in Safe Mode when a Safe Mode start fails and is tried again', async () => {
    const { recovery, outcomes, launches, shown, settle } = createHost();
    outcomes.push('fail', 'fail');
    await recovery.start();
    recovery.act('safe-mode');
    await settle();
    expect(shown().at(-1)).toBe(SAFE_MODE_FAILED_SCREEN);
    recovery.act('safe-mode');
    expect(recovery.running()).toBeUndefined();
    recovery.act('retry');
    await settle();
    expect(launches).toEqual([false, true, true]);
  });

  it('stops a hub whose process gave up and offers Safe Mode at once', async () => {
    const { host, recovery, launches, shown, settle } = createHost();
    await recovery.start();
    host.stop.mockRejectedValueOnce(new Error('did not exit'));
    recovery.hubDegraded();
    recovery.hubDegraded();
    await settle();
    recovery.hubDegraded();
    expect(host.stop).toHaveBeenCalledOnce();
    expect(shown().at(-1)).toBe(SAFE_MODE_OFFER_SCREEN);
    recovery.act('safe-mode');
    await settle();
    expect(launches).toEqual([false, true]);
  });

  it('shows and starts nothing once Po is quitting', async () => {
    const { host, recovery, outcomes, shown, quit } = createHost();
    outcomes.push('fail');
    const starting = recovery.start();
    quit.abort();
    await starting;
    recovery.act('retry');
    recovery.hubDegraded();
    expect(shown()).toEqual([startingScreen(0)]);
    expect(host.launch).toHaveBeenCalledOnce();
    expect(host.crashes.record).not.toHaveBeenCalled();
  });
});

describe('recovery files', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-recovery-'));
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  it('counts recent crashes only, and keeps a bounded number of them', () => {
    const minute = 60_000;
    const now = 100 * minute;
    expect(addCrash(undefined, now)).toEqual({ crashes: [now], repeated: false });
    // Too old, in the future, or not a time.
    expect(addCrash([now - 31 * minute, now + minute, 'x', null], now)).toEqual({ crashes: [now], repeated: false });
    expect(addCrash([now - 4, now - 3, now - 2, now - 1], now)).toEqual({
      crashes: [now - 2, now - 1, now],
      repeated: true,
    });
  });

  it('remembers crashes between launches until cleared, and survives a damaged file', async () => {
    const file = path.join(directory, 'state', 'startup-crashes.json');
    const onNotice = vi.fn();
    const launch = () => createCrashRecord(file, onNotice);
    expect(await launch().record()).toBe(false);
    expect(await launch().record()).toBe(false);
    expect(await launch().record()).toBe(true);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await launch().clear();
    expect(await launch().record()).toBe(false);
    await fs.writeFile(file, '{broken');
    expect(await launch().record()).toBe(false);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('reports a record it cannot write instead of blocking recovery', async () => {
    const onNotice = vi.fn();
    await fs.writeFile(path.join(directory, 'file'), '');
    expect(await createCrashRecord(path.join(directory, 'file', 'crashes.json'), onNotice).record()).toBe(false);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Crash record unavailable'));
  });

  it('keeps this log and the previous one, private and bounded', async () => {
    const logs = path.join(directory, 'logs');
    const read = (name: string) => fs.readFile(path.join(logs, name), 'utf8').catch(() => '');
    createDiagnosticsLog(logs).write('first launch');
    await vi.waitFor(async () => expect(await read('desktop.log')).toMatch(/^\d{4}-\S+Z first launch\n$/u));

    const log = createDiagnosticsLog(logs, 60);
    log.write('second launch');
    await vi.waitFor(async () => expect(await read('desktop.log')).toContain('second launch'));
    expect(await read('desktop.previous.log')).toContain('first launch');
    expect((await fs.stat(log.file)).mode & 0o777).toBe(0o600);

    log.write('fills the file up to its limit');
    log.write('newest');
    await vi.waitFor(async () => expect(await read('desktop.log')).toMatch(/^\S+ newest\n$/u));
    await vi.waitFor(async () => expect(await read('desktop.previous.log')).toContain('fills the file'));
  });
});
