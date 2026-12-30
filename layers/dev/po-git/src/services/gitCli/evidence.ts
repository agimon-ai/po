import type { GitHostCapabilities } from '../gitHostCapabilities';
import { runGit } from './process';

// Pin the checkout (no parent discovery), skip index refresh and suppress Git helpers.
const PREFIX = [
  '--git-dir=.git',
  '--work-tree=.',
  '--no-optional-locks',
  '--no-pager',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
];

async function read(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  const result = await runGit(cwd, [...PREFIX, ...args], {
    timeout: 10_000,
    signal,
    host,
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  });
  signal?.throwIfAborted();
  if (result.code !== 0 || result.overflow || result.timedOut) throw new Error('Git evidence unavailable.');
  return result.stdout;
}

export async function workspaceHistory(
  cwd: string,
  signal: AbortSignal,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  const log = await read(
    cwd,
    ['log', '--max-count=10', '--no-show-signature', '--no-patch', '--no-notes', '--format=%H %ct', 'HEAD', '--'],
    signal,
    host,
  );
  return log
    .trim()
    .split('\n')
    .map((line) => {
      const [id, timestamp] = line.split(' ');
      if (!id || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id) || !timestamp || !/^\d+$/u.test(timestamp))
        throw new Error('Git evidence unavailable.');
      return { id, committedAt: Number(timestamp) };
    });
}

export async function workspaceChanges(
  cwd: string,
  signal?: AbortSignal,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  // Even status can execute a repository-configured clean or process filter.
  const names = await read(cwd, ['config', '--name-only', '--list', '--includes'], signal, host);
  if (/^filter\./imu.test(names)) throw new Error('Git evidence unavailable.');
  const status = await read(
    cwd,
    ['status', '--porcelain=v1', '--no-renames', '--ignore-submodules=all', '--untracked-files=normal', '--'],
    signal,
    host,
  );
  return status.split('\n').filter(Boolean);
}
