import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import {
  attributePackage,
  attributePackageSnapshot,
  installProcessGuards,
  UNCAUGHT_EXIT_CODE,
} from '../../src/cli/server/processGuards';

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function spyOnManifestRead() {
  const files = cliHost.files();
  vi.spyOn(cliHost, 'files').mockReturnValue(files);
  return vi.spyOn(files, 'readTextFile');
}

function guarded() {
  const target = new EventEmitter() as unknown as NodeJS.Process;
  const write = vi.fn();
  const exit = vi.fn();
  const stop = vi.fn(async () => undefined);
  const remove = installProcessGuards({ write, exit, stop, stopDeadlineMs: 1_000 }, target);
  return { target, write, exit, stop, remove };
}

describe('installProcessGuards', () => {
  it('logs a throwing async callback and keeps the server up without arming a deadline', async () => {
    vi.useFakeTimers();
    const { target, write, exit, stop, remove } = guarded();
    const error = new Error('late failure');
    error.stack =
      'Error: late failure\n    at cb (/repo/node_modules/.upm/@scope+bad-ext@1.0.0/node_modules/@scope/bad-ext/dist/index.mjs:3:9)';

    target.emit('unhandledRejection', error, Promise.resolve());

    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('unhandled rejection from @scope/bad-ext'));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stop).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    remove();
  });

  it('keeps a real process alive through an unhandled rejection', async () => {
    const { remove, write } = installProcessGuardsOnProcess();
    void (async () => {
      await Promise.resolve();
      throw new Error('async callback failed');
    })();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(write).toHaveBeenCalledWith(expect.stringContaining('async callback failed'));
    remove();
  });

  it.each(['hangs', 'rejects'] as const)(
    'keeps the crash deadline and original log when attribution %s',
    async (failure) => {
      vi.useFakeTimers();
      const read = spyOnManifestRead();
      if (failure === 'hangs') read.mockImplementation(() => new Promise(() => undefined));
      else read.mockRejectedValue(new Error('manifest unavailable'));
      const { target, write, exit, stop, remove } = guarded();
      let completeStop!: () => void;
      stop.mockImplementation(
        () =>
          new Promise<undefined>((resolve) => {
            completeStop = () => resolve(undefined);
          }),
      );
      const error = new Error('original crash');
      error.stack = 'Error: original crash\n    at f (/repo/node_modules/.po-snapshots/abc/dist/index.mjs:1:1)';
      target.emit('uncaughtException', error);
      expect(write).toHaveBeenCalledWith(expect.stringContaining('original crash'));
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      target.emit('uncaughtException', new Error('second crash'));
      expect(write).toHaveBeenCalledWith(expect.stringContaining('second crash'));
      expect(stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(exit).toHaveBeenCalledExactlyOnceWith(UNCAUGHT_EXIT_CODE);
      completeStop();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledTimes(1);
      remove();
    },
  );

  it('does not wait for hung attribution when graceful crash shutdown finishes', async () => {
    spyOnManifestRead().mockImplementation(() => new Promise(() => undefined));
    const { target, write, exit, stop, remove } = guarded();
    const error = new Error('crash before read');
    error.stack = 'Error: crash before read\n    at f (/repo/node_modules/.po-snapshots/abc/dist/index.mjs:1:1)';
    target.emit('uncaughtException', error);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(UNCAUGHT_EXIT_CODE));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('crash before read'));
    remove();
  });

  it('keeps the fatal exit code when starting shutdown throws synchronously', async () => {
    vi.useFakeTimers();
    const { target, write, exit, stop, remove } = guarded();
    stop.mockImplementation(() => {
      throw new Error('stop could not start');
    });
    target.emit('uncaughtException', new Error('original crash'));
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('stop could not start'));
    expect(exit).toHaveBeenCalledExactlyOnceWith(UNCAUGHT_EXIT_CODE);
    expect(vi.getTimerCount()).toBe(0);
    remove();
  });

  it('stops gracefully, then exits 70 on an uncaught exception', async () => {
    const { target, exit, stop, remove } = guarded();
    target.emit('uncaughtException', new Error('sync crash'));
    target.emit('uncaughtException', new Error('second crash'));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(UNCAUGHT_EXIT_CODE));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('crash');
    remove();
  });
});

function installProcessGuardsOnProcess() {
  const write = vi.fn();
  // Vitest's own listener stays registered; this guard only has to observe the rejection.
  const remove = installProcessGuards({
    write,
    exit: vi.fn(),
    stop: async () => undefined,
  });
  return { write, remove };
}

describe('attributePackage', () => {
  it('names a snapshot by its copied package.json', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-attr-'));
    temporary.push(root);
    const snapshot = path.join(root, 'node_modules', '.po-snapshots', 'abc123');
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'package.json'), JSON.stringify({ name: '@local/ext' }));
    const error = new Error('x');
    error.stack = `Error: x\n    at f (file://${snapshot}/dist/index.mjs:1:1)`;
    expect(await attributePackage(error)).toBe('@local/ext');
    // The snapshot hash tells a retiring generation's late rejection from the one that replaced it.
    expect(await attributePackageSnapshot(error)).toEqual({ packageName: '@local/ext', snapshotHash: 'abc123' });
  });

  it('returns undefined without a package path', async () => {
    const error = new Error('plain');
    error.stack = 'Error: plain\n    at f (/repo/node_modules/ws/lib/index.js:1:1)';
    expect(await attributePackage(error)).toBeUndefined();
    expect(await attributePackage('not an error')).toBeUndefined();
  });
});
