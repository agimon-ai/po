import { translateMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it, vi } from 'vitest';

import { createHeadlessRunnersCommand } from '../../src/services/headless';
import type { RunnerDependencies } from '../../src/services/runnerDependencies/type';
import type { BashRunResult } from '../../src/types/bashRunService';
import { createTestRunnerPlatform } from '../helpers/platform';

// Each record stops unless its id says otherwise, so one call can show a mixed result.
vi.mock('../../src/services/reconcile', () => ({
  stopRunnerProcess: vi.fn(async (record: { id: string }) => record.id !== 'stuck'),
}));

const started: BashRunResult = {
  kind: 'completed',
  id: 'runner-a',
  name: 'dev',
  output: '',
  exitCode: 0,
  signal: null,
  logPath: '/tmp/dev.log',
  backend: 'native',
};

/** `/runners start` in /w/po, where only /w/po/web is a folder. */
function start(args: string, result: BashRunResult = started) {
  const run = vi.fn(async () => result);
  const onStart = vi.fn();
  const notify = vi.fn(async (_message: unknown) => undefined);
  const fs = {
    fileInfo: vi.fn(async (path: string) =>
      path === '/w/po/web' ? { ok: true, value: { kind: 'directory' } } : { ok: false, error: new Error('missing') },
    ),
  };
  const command = createHeadlessRunnersCommand(
    { platform: createTestRunnerPlatform(), bashRunService: { run } } as unknown as RunnerDependencies,
    {
      fs: fs as never,
      onStart,
    },
  );
  const done = command.execute(`start ${args}`, { cwd: '/w/po', sessionId: 's1', client: { notify } } as never);
  return { done, run, onStart, notify };
}

describe('/runners start', () => {
  it('delivers keyed folder errors for each device language while preserving the folder', async () => {
    const { done, notify } = start('cwd=pkgs -- pnpm dev');
    await done;
    const message = notify.mock.calls[0]?.[0] as unknown as {
      body: string;
      localization: { body: { key: string; fallback: string; vars: Record<string, string> } };
    };
    const copy = message.localization.body;
    expect(copy).toEqual({
      key: 'runner.notice.folderMissing',
      fallback: 'That folder does not exist: {folder}',
      vars: { folder: 'pkgs' },
    });
    const catalogs = { 'zh-CN': { 'runner.notice.folderMissing': '文件夹不存在：{folder}' } };
    expect(translateMessage(catalogs, undefined, copy.key, copy.fallback, copy.vars)).toBe(message.body);
    expect(translateMessage(catalogs, 'en', copy.key, copy.fallback, copy.vars)).toBe(message.body);
    expect(translateMessage(catalogs, 'zh-CN', copy.key, copy.fallback, copy.vars)).toBe('文件夹不存在：pkgs');
  });

  it('runs a relative folder from the session directory, not the server', async () => {
    const { done, run, onStart } = start('cwd=web -- pnpm dev');
    await done;
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/w/po/web' }));
    expect(onStart).toHaveBeenCalledWith('s1', undefined);
  });

  it('runs in the session directory when no folder is given', async () => {
    const { done, run } = start('-- pnpm dev');
    await done;
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/w/po' }));
  });

  it('does not start in a folder that is not there, and says so to the panel', async () => {
    const { done, run, onStart, notify } = start('cwd=pkgs -- pnpm dev');
    await done;
    expect(run).not.toHaveBeenCalled();
    expect(onStart).toHaveBeenCalledWith('s1', 'That folder does not exist: pkgs', 'folder_missing');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });

  it('hands a failed start to the panel too', async () => {
    const { done, onStart } = start('-- pnpm dev', { kind: 'failed', id: 'r', name: 'dev', error: 'no terminal' });
    await expect(done).rejects.toThrow('no terminal');
    expect(onStart).toHaveBeenCalledWith('s1', 'no terminal', 'start_failed');
  });
});

describe('/runners stop --all', () => {
  function stopAll(ids: string[]) {
    const complete = vi.fn(async (_id: string, _exit: unknown, _sessionId: string) => undefined);
    const onStopFailure = vi.fn();
    const notify = vi.fn(async (_message: unknown) => undefined);
    const runnerRegistry = {
      listBySession: vi.fn(async (sessionId: string) => (sessionId === 's1' ? ids.map((id) => ({ id })) : [])),
      complete,
    };
    const command = createHeadlessRunnersCommand(
      { platform: createTestRunnerPlatform(), runnerRegistry } as unknown as RunnerDependencies,
      {
        onStopFailure,
      },
    );
    const done = command.execute('stop --all end of day', {
      cwd: '/w/po',
      sessionId: 's1',
      client: { notify },
    } as never);
    return { done, complete, onStopFailure, notify };
  }

  it('stops and records every runner in the session in one request', async () => {
    const { done, complete, onStopFailure, notify } = stopAll(['a', 'b']);
    await done;
    expect(complete.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(complete).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({ reason: 'stopped', stopReason: 'end of day' }),
      's1',
    );
    expect(onStopFailure).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'Stopped 2 runners.',
        level: 'info',
        localization: {
          body: {
            key: 'runner.notice.stoppedAll',
            fallback: 'Stopped {count} runners.',
            vars: { count: '2', failed: '0' },
          },
        },
      }),
    );
  });

  it('hands a runner that would not stop to its Stop button and says so', async () => {
    const { done, complete, onStopFailure, notify } = stopAll(['a', 'stuck']);
    await done;
    expect(complete.mock.calls.map(([id]) => id)).toEqual(['a']);
    expect(onStopFailure).toHaveBeenCalledWith('s1', 'stuck', 'Could not stop runner stuck.');
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Stopped 1 runners; 1 did not stop.', level: 'error' }),
    );
  });
});
