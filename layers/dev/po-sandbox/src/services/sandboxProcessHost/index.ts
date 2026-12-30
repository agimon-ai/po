import type {
  PoHostNetworkService,
  PoHostProcessService,
  PoHostRuntimeService,
  PoLocalFileReader,
  PoProcessSignal,
} from '@agimon-ai/po-contract';
import type { Path } from 'effect';

import type { ProcessPlatform, ProcessSignal } from '../processIdentity/type';
import type { SystemSandboxHost } from '../systemSandbox/type';
import type {
  GuestStream,
  LoopbackForwarder,
  RunnerBootstrap,
  SandboxInstallHost,
  SandboxProcessHostServices,
  SandboxRunnerFs,
  SelfContainedInstall,
  SpawnDetachedOptions,
} from './type';

/** Short enough for a Unix socket path on macOS (about 104 bytes) once a socket name is appended. */
const SOCKET_DIR_PREFIX = '/tmp/po-sb-';
const LOG_MODE = 0o600;
const NOT_FOUND = 'ENOENT';
const RUNNER_ENTRY = 'unkernelRunner';
/** Packages the contained server loads at start; each must resolve inside the install root. */
const INSTALL_PROBES = ['@agimon-ai/po-core/package.json', 'effect/package.json'];

function fileUrlFromPath(filePath: string, sep: string): URL {
  const posix = sep === '\\' ? filePath.replaceAll('\\', '/') : filePath;
  const rooted = posix.startsWith('/') ? posix : `/${posix}`;
  const encoded = rooted
    .split('/')
    .map((segment, index) =>
      index === 1 && sep === '\\' && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join('/');
  return new URL(`file://${encoded}`);
}

function requireService<T>(service: T | undefined, name: string): T {
  if (service === undefined) throw new Error(`Host ${name} service is not available on this runtime.`);
  return service;
}

/** Starts `command` in its own process group, detached from the hub, with output in `logFile`. */
export async function spawnDetached(
  hostRuntime: Pick<PoHostRuntimeService, 'spawnDetachedToLog'>,
  command: string,
  args: readonly string[],
  options: SpawnDetachedOptions,
): Promise<{ pid: number }> {
  const spawnDetachedToLog = requireService(hostRuntime.spawnDetachedToLog, 'detached process launcher');
  return spawnDetachedToLog(command, args, { ...options, logMode: LOG_MODE });
}

/** Sends `signal` to the whole process group led by `pid`. False when the group is gone. */
const SUPPORTED_SIGNALS: ReadonlySet<string> = new Set<PoProcessSignal>([
  'SIGINT',
  'SIGTERM',
  'SIGKILL',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
]);

function toPoSignal(signal: ProcessSignal): PoProcessSignal {
  if (!SUPPORTED_SIGNALS.has(signal)) throw new Error(`Unsupported process signal: ${signal}.`);
  return signal as PoProcessSignal;
}

export function signalProcessGroup(
  hostProcess: Pick<PoHostProcessService, 'kill'>,
  pid: number,
  signal: ProcessSignal,
): boolean {
  const kill = requireService(hostProcess.kill, 'process signaling');
  try {
    kill(-pid, toPoSignal(signal));
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'ESRCH') return false;
    throw error;
  }
}

/** Sends `signal` to one process. False when it is gone. */
export function signalPid(
  hostProcess: Pick<PoHostProcessService, 'kill'>,
  pid: number,
  signal: ProcessSignal | 0,
): boolean {
  const kill = requireService(hostProcess.kill, 'process signaling');
  try {
    kill(pid, signal === 0 ? 0 : toPoSignal(signal));
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ESRCH') return false;
    // Another user's process exists but is not ours to signal.
    if (code === 'EPERM') return signal === 0;
    throw error;
  }
}

export function platform(hostProcess: Pick<PoHostProcessService, 'platform'>): ProcessPlatform {
  return hostProcess.platform as ProcessPlatform;
}

/** The hub's own process id, never a sandbox process. */
export function hubPid(hostProcess: Pick<PoHostProcessService, 'pid'>): number {
  return hostProcess.pid;
}

/**
 * Whether `serverEntry` and the packages it loads all resolve inside `installRoot`. A pnpm isolated store links
 * dependencies from outside the install, which a sandbox profile granting only the install root cannot read.
 */
export async function verifySelfContainedInstall(
  path: Path.Path,
  serverEntry: string,
  installRoot: string,
  host: SandboxInstallHost,
): Promise<SelfContainedInstall> {
  let root: string;
  let entry: string;
  try {
    root = await host.localFiles.realpath(installRoot);
    entry = await host.localFiles.realpath(serverEntry);
  } catch (error) {
    return { ok: false, reason: `The Po CLI install could not be read: ${(error as Error).message}` };
  }
  const within = (candidate: string) => candidate === root || candidate.startsWith(`${root}${path.sep}`);
  if (!within(entry)) return { ok: false, reason: 'The Po server entry resolves outside its install root.' };
  const entryUrl = fileUrlFromPath(entry, path.sep);
  for (const probe of INSTALL_PROBES) {
    let resolved: string;
    try {
      resolved = await host.localFiles.realpath(host.moduleLoader.resolve(probe, entryUrl));
    } catch {
      return { ok: false, reason: `The Po CLI install cannot resolve ${probe}.` };
    }
    if (!within(resolved))
      return {
        ok: false,
        reason: `The Po CLI install links ${probe} from outside its install root (a pnpm store install). Install it with npm.`,
      };
  }
  return { ok: true };
}

/**
 * The built unkernel runner entry, found by walking up from this module to the `bin` directory beside it. Source
 * modules select the built entry, so Node can resolve its imports.
 */
export async function resolveRunnerEntry(
  path: Path.Path,
  localFiles: Pick<PoLocalFileReader, 'realpath'>,
  modulePath: string = import.meta.filename,
): Promise<string> {
  const source = path.extname(modulePath) === '.ts';
  let directory = path.dirname(modulePath);
  while (true) {
    const entry = source
      ? path.join(directory, 'dist', 'bin', `${RUNNER_ENTRY}.mjs`)
      : path.join(directory, 'bin', `${RUNNER_ENTRY}.mjs`);
    try {
      return await localFiles.realpath(entry);
    } catch (error) {
      if ((error as { code?: string }).code !== NOT_FOUND) throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(`Cannot find bin/${RUNNER_ENTRY}.mjs by walking up from ${modulePath}.`);
}

/** Listens on `127.0.0.1:port` and pipes each connection into a fresh guest stream. */
export async function createLoopbackForwarder(
  hostNetwork: Pick<PoHostNetworkService, 'createLoopbackForwarder'>,
  port: number,
  connectGuest: () => Promise<GuestStream>,
): Promise<LoopbackForwarder> {
  const forward = requireService(hostNetwork.createLoopbackForwarder, 'network loopback forwarder');
  return forward(port, connectGuest);
}

/** Reads the runner's JSON config and its auth token. */
export async function readRunnerBootstrap(
  fs: Pick<SandboxRunnerFs, 'readUtf8'>,
  configPath: string,
  tokenPath: string,
): Promise<RunnerBootstrap> {
  const [config, token] = await Promise.all([fs.readUtf8(configPath), fs.readUtf8(tokenPath)]);
  return { config: JSON.parse(config) as unknown, token: token.trim() };
}

/** Atomically creates an unpredictable owner-only directory under `/tmp` and returns its real path. */
export async function createShortSocketDir(
  hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
): Promise<string> {
  const dirs = requireService(hostRuntime.privateSocketDirectories, 'private socket directory');
  return dirs.create(SOCKET_DIR_PREFIX);
}

/** True only for a real, owner-only directory of this user whose path is already canonical. Fails closed. */
export async function verifyOwnedSocketDir(
  hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
  dir: string,
): Promise<boolean> {
  const dirs = hostRuntime.privateSocketDirectories;
  if (dirs === undefined) return false;
  return dirs.verifyOwned(dir);
}

/** Removes a socket directory, only once it is proven ours. */
export async function removeShortSocketDir(
  hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
  dir: string,
): Promise<void> {
  const dirs = requireService(hostRuntime.privateSocketDirectories, 'private socket directory');
  return dirs.remove(dir);
}

/** The host's own interface addresses (IPv4), which a guest must never reach. */
export function hostAddresses(hostProcess: Pick<PoHostProcessService, 'networkInterfaces'>): string[] {
  const networkInterfaces = requireService(hostProcess.networkInterfaces, 'network interface listing');
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4')
    .map((entry) => entry.address);
}

/** Whether a file exists at `filePath`. */
export async function fileExists(fs: Pick<SandboxRunnerFs, 'exists'>, filePath: string): Promise<boolean> {
  return fs.exists(filePath);
}

/** Binds explicit host services into the `SystemSandboxHost` interface. */
export function createSandboxProcessHost(services: SandboxProcessHostServices): SystemSandboxHost {
  const { hostRuntime, hostProcess, moduleLoader } = services;
  return {
    spawnDetached: (command, args, options) => spawnDetached(hostRuntime, command, args, options),
    signalProcessGroup: (pid, signal) => signalProcessGroup(hostProcess, pid, signal),
    signalPid: (pid, signal) => signalPid(hostProcess, pid, signal),
    platform: () => platform(hostProcess),
    hubPid: () => hubPid(hostProcess),
    verifySelfContainedInstall: (path, serverEntry, installRoot) =>
      verifySelfContainedInstall(path, serverEntry, installRoot, {
        localFiles: requireService(hostRuntime.localFiles, 'local files'),
        moduleLoader,
      }),
    createShortSocketDir: () => createShortSocketDir(hostRuntime),
    verifyOwnedSocketDir: (dir) => verifyOwnedSocketDir(hostRuntime, dir),
    removeShortSocketDir: (dir) => removeShortSocketDir(hostRuntime, dir),
  };
}
