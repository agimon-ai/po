import { BACKGROUND_CONTEXT, type Shell, withAbortSignal } from '@agimon-ai/po-core/platform';

import type { ContainerEngine, ContainerEngineAvailability, ContainerEngineResult } from './type';

/** Every plan uses docker's run syntax; podman, nerdctl and finch can stand in under this name. */
export const ENGINE_COMMAND = 'docker';
const COMMAND_NOT_FOUND = 127;
export const ENGINE_MISSING =
  'Docker is not installed, or it is not on the PATH Po runs with. Install Docker, then wait for Po to check again.';
export const ENGINE_NOT_RUNNING = 'Docker is installed but not running';
const START_ENGINE = 'Start Docker, then wait for Po to check again.';

function definedEnvironment(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/**
 * The engine over the injected `po/shell`, with the hub's admitted environment (PATH, DOCKER_HOST and the
 * engine's own settings) and never the server process environment.
 */
export function createShellContainerEngine(
  shell: Shell,
  environment: Readonly<Record<string, string | undefined>>,
): ContainerEngine {
  const env = definedEnvironment(environment);
  return {
    async run(args, signal) {
      let stdout = '';
      let stderr = '';
      const result = await shell.exec(
        [ENGINE_COMMAND, ...args],
        {
          env,
          inheritEnv: false,
          onOutput: (text, _context, { stream }) => {
            if (stream === 'stdout') stdout += text;
            else stderr += text;
          },
        },
        signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
      );
      if (!result.ok) throw result.error;
      return { exitCode: result.value.exitCode, stdout, stderr } satisfies ContainerEngineResult;
    },
  };
}

export function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

/** `docker info` reaches the daemon, unlike `--version`. A missing or stopped engine reports why and never throws. */
export async function checkContainerEngine(
  engine: ContainerEngine,
  signal?: AbortSignal,
): Promise<ContainerEngineAvailability> {
  let result: ContainerEngineResult;
  try {
    result = await engine.run(['info', '--format', '{{.ServerVersion}}'], signal);
  } catch {
    return { available: false, reason: ENGINE_MISSING };
  }
  if (result.exitCode === 0) return { available: true };
  if (result.exitCode === COMMAND_NOT_FOUND) return { available: false, reason: ENGINE_MISSING };
  const detail = firstLine(result.stderr) || firstLine(result.stdout);
  const cause = detail ? `${ENGINE_NOT_RUNNING}: ${detail.replace(/\.$/u, '')}` : ENGINE_NOT_RUNNING;
  return { available: false, reason: `${cause}. ${START_ENGINE}` };
}

/** The `node` image's own user; a virtual-machine engine maps its files to the host user on shared folders. */
export const VM_CONTAINER_USER = { uid: 1000, gid: 1000 } as const;

/**
 * The user every workspace container runs as. On Linux it is the host user, so files in the workspace and `P` stay
 * the host user's and the 0600 token file stays readable without capabilities. Elsewhere (Docker Desktop) the
 * engine's virtual machine maps ownership itself, and `1000:1000` keeps the server off root.
 */
export async function containerUser(
  shell: Shell,
  environment: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<{ uid: number; gid: number }> {
  const env = definedEnvironment(environment);
  const output = async (command: readonly string[]): Promise<string> => {
    let text = '';
    const result = await shell.exec(
      command,
      {
        env,
        inheritEnv: false,
        onOutput: (chunk, _context, { stream }) => {
          if (stream === 'stdout') text += chunk;
        },
      },
      signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
    );
    if (!result.ok || result.value.exitCode !== 0) throw new Error(`${command.join(' ')} failed.`);
    return text.trim();
  };
  if ((await output(['uname', '-s'])) !== 'Linux') return { ...VM_CONTAINER_USER };
  const uid = Number(await output(['id', '-u']));
  const gid = Number(await output(['id', '-g']));
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) throw new Error('Could not read the host user id.');
  return { uid, gid };
}
