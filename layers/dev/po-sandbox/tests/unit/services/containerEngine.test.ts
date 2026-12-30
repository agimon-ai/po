import type { Shell } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import {
  checkContainerEngine,
  createShellContainerEngine,
  ENGINE_MISSING,
  containerUser,
} from '../../../src/services/containerEngine';
import type { ContainerEngine } from '../../../src/services/containerEngine/type';

type Reply = { exitCode: number; stdout?: string; stderr?: string } | 'spawn-error';

function fakeShell(reply: (command: readonly string[]) => Reply) {
  const exec = vi.fn<Shell['exec']>(async (command, options, context) => {
    const answer = reply(command as readonly string[]);
    if (answer === 'spawn-error')
      return { ok: false, error: Object.assign(new Error('spawn docker ENOENT'), { code: 'spawn_error' }) } as never;
    if (answer.stdout) options?.onOutput?.(answer.stdout, context, { stream: 'stdout' });
    if (answer.stderr) options?.onOutput?.(answer.stderr, context, { stream: 'stderr' });
    return { ok: true, value: { exitCode: answer.exitCode } };
  });
  return { shell: { exec, cleanup: vi.fn() } as unknown as Shell, exec };
}

describe('createShellContainerEngine', () => {
  it('runs docker through po/shell with the admitted environment, never the process environment', async () => {
    const { shell, exec } = fakeShell(() => ({ exitCode: 0, stdout: 'out', stderr: 'err' }));
    const engine = createShellContainerEngine(shell, { PATH: '/usr/bin', UNSET: undefined });

    await expect(engine.run(['ps'])).resolves.toEqual({ exitCode: 0, stdout: 'out', stderr: 'err' });
    expect(exec).toHaveBeenCalledWith(
      ['docker', 'ps'],
      expect.objectContaining({ env: { PATH: '/usr/bin' }, inheritEnv: false }),
      expect.anything(),
    );
  });

  it('rejects when docker cannot be spawned', async () => {
    const { shell } = fakeShell(() => 'spawn-error');
    await expect(createShellContainerEngine(shell, {}).run(['info'])).rejects.toThrow('ENOENT');
  });
});

describe('checkContainerEngine', () => {
  const engine = (run: ContainerEngine['run']): ContainerEngine => ({ run });

  it('is available when docker info reaches the daemon', async () => {
    const run = vi.fn<ContainerEngine['run']>(async () => ({ exitCode: 0, stdout: '29.0.0\n', stderr: '' }));
    await expect(checkContainerEngine(engine(run))).resolves.toEqual({ available: true });
    expect(run).toHaveBeenCalledWith(['info', '--format', '{{.ServerVersion}}'], undefined);
  });

  it('reports a missing engine without throwing', async () => {
    await expect(
      checkContainerEngine(
        engine(async () => {
          throw new Error('spawn docker ENOENT');
        }),
      ),
    ).resolves.toEqual({ available: false, reason: ENGINE_MISSING });
    await expect(
      checkContainerEngine(engine(async () => ({ exitCode: 127, stdout: '', stderr: '' }))),
    ).resolves.toEqual({
      available: false,
      reason: ENGINE_MISSING,
    });
  });

  it('reports a stopped daemon with the engine`s own reason and what to do', async () => {
    await expect(
      checkContainerEngine(
        engine(async () => ({
          exitCode: 1,
          stdout: '',
          stderr: '\nCannot connect to the Docker daemon at unix:///var/run/docker.sock.\nmore\n',
        })),
      ),
    ).resolves.toEqual({
      available: false,
      reason:
        'Docker is installed but not running: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Start Docker, then wait for Po to check again.',
    });
    await expect(checkContainerEngine(engine(async () => ({ exitCode: 1, stdout: '', stderr: '' })))).resolves.toEqual({
      available: false,
      reason: 'Docker is installed but not running. Start Docker, then wait for Po to check again.',
    });
  });
});

describe('containerUser', () => {
  it('is the host uid and gid on Linux', async () => {
    const replies: Record<string, string> = { 'uname -s': 'Linux\n', 'id -u': '1000\n', 'id -g': '1001\n' };
    const { shell } = fakeShell((command) => ({ exitCode: 0, stdout: replies[command.join(' ')] ?? '' }));
    await expect(containerUser(shell, {})).resolves.toEqual({ uid: 1000, gid: 1001 });
  });

  it('is 1000:1000 on other hosts, never root', async () => {
    const { shell, exec } = fakeShell(() => ({ exitCode: 0, stdout: 'Darwin\n' }));
    await expect(containerUser(shell, {})).resolves.toEqual({ uid: 1000, gid: 1000 });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
