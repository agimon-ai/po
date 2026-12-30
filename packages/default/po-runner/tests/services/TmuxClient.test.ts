import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import type { RunnerHostPlatform } from '../../src/services/runnerPlatform';
import { TmuxClient } from '../../src/services/tmuxClient';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

function createClient(
  handler: (args: readonly string[]) => { returnCode: number; stdout: string; stderr: string } | Error,
): TmuxClient {
  const base = createTestRunnerPlatform();
  const spawnExtendedProcess = vi.fn((_binary: string, args: readonly string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      const outcome = handler(args);
      if (outcome instanceof Error) {
        child.emit('error', outcome);
        return;
      }
      if (outcome.stdout) child.stdout.write(outcome.stdout);
      if (outcome.stderr) child.stderr.write(outcome.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', outcome.returnCode, null);
    });
    return child as never;
  });
  const platform: RunnerHostPlatform = {
    ...base,
    hostRuntime: {
      ...base.hostRuntime,
      spawnExtendedProcess,
    },
  };
  return new TmuxClient('po-test', {}, 'tmux', platform, runnerEffectsForTest());
}

describe('TmuxClient', () => {
  describe('format', () => {
    it('returns stdout without a trailing newline on success', async () => {
      const client = createClient(() => ({ returnCode: 0, stdout: '12345\n', stderr: '' }));
      await expect(client.format('po-tmux-run-1', '#{pane_pid}')).resolves.toBe('12345');
    });

    it.each([
      '',
      "can't find session: po-tmux-run-1\n",
      "can't find window: po-tmux-run-1\n",
      "can't find pane: po-tmux-run-1\n",
      'no server running on /tmp/tmux-1000/po-test\n',
      'error connecting to /tmp/tmux-1000/po-test (No such file or directory)\n',
    ])('returns undefined for missing target diagnostic: %j', async (stderr) => {
      const client = createClient(() => ({ returnCode: 1, stdout: '', stderr }));
      await expect(client.format('po-tmux-run-1', '#{pane_pid}')).resolves.toBeUndefined();
    });

    it.each([
      { returnCode: 1, stderr: 'error connecting to /tmp/tmux-1000/po-test (Permission denied)\n' },
      { returnCode: 1, stderr: 'unknown option: -F\n' },
      { returnCode: 2, stderr: '' },
    ])('throws on non-missing failure %j', async ({ returnCode, stderr }) => {
      const client = createClient(() => ({ returnCode, stdout: '', stderr }));
      await expect(client.format('po-tmux-run-1', '#{pane_pid}')).rejects.toThrow('Could not query tmux target');
    });

    it('propagates transport/spawn rejections', async () => {
      const client = createClient(() => new Error('spawn tmux ENOENT'));
      await expect(client.format('po-tmux-run-1', '#{pane_pid}')).rejects.toThrow('ENOENT');
    });
  });

  describe('sessionMissing', () => {
    it('returns false when session exists', async () => {
      const client = createClient(() => ({ returnCode: 0, stdout: '', stderr: '' }));
      await expect(client.sessionMissing('po-tmux-run-1')).resolves.toBe(false);
    });

    it.each([
      '',
      "can't find session: po-tmux-run-1\n",
      'no server running on /tmp/tmux-1000/po-test\n',
      'error connecting to /tmp/tmux-1000/po-test (No such file or directory)\n',
    ])('returns true for missing session diagnostic: %j', async (stderr) => {
      const client = createClient(() => ({ returnCode: 1, stdout: '', stderr }));
      await expect(client.sessionMissing('po-tmux-run-1')).resolves.toBe(true);
    });

    it.each([
      { returnCode: 1, stderr: 'error connecting to /tmp/tmux-1000/po-test (Permission denied)\n' },
      { returnCode: 1, stderr: "can't find pane: po-tmux-run-1\n" },
      { returnCode: 2, stderr: '' },
    ])('throws on non-missing failure %j', async ({ returnCode, stderr }) => {
      const client = createClient(() => ({ returnCode, stdout: '', stderr }));
      await expect(client.sessionMissing('po-tmux-run-1')).rejects.toThrow('Could not query tmux session');
    });

    it('propagates transport/spawn rejections', async () => {
      const client = createClient(() => new Error('spawn tmux ENOENT'));
      await expect(client.sessionMissing('po-tmux-run-1')).rejects.toThrow('ENOENT');
    });
  });
});
