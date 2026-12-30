import type {
  PoHostNetworkService,
  PoHostProcessService,
  PoHostRuntimeService,
  PoLocalFileReader,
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

// Native sandboxes run host processes, which an edge runtime has none of.
function unsupported(): never {
  throw new Error('Native workspace sandboxes are not available on this runtime.');
}

export async function spawnDetached(
  _hostRuntime: Pick<PoHostRuntimeService, 'spawnDetachedToLog'>,
  _command: string,
  _args: readonly string[],
  _options: SpawnDetachedOptions,
): Promise<{ pid: number }> {
  return unsupported();
}

export function signalProcessGroup(
  _hostProcess: Pick<PoHostProcessService, 'kill'>,
  _pid: number,
  _signal: ProcessSignal,
): boolean {
  return unsupported();
}

export function signalPid(
  _hostProcess: Pick<PoHostProcessService, 'kill'>,
  _pid: number,
  _signal: ProcessSignal | 0,
): boolean {
  return unsupported();
}

export function platform(_hostProcess: Pick<PoHostProcessService, 'platform'>): ProcessPlatform {
  return unsupported();
}

export function hubPid(_hostProcess: Pick<PoHostProcessService, 'pid'>): number {
  return unsupported();
}

export async function verifySelfContainedInstall(
  _path: Path.Path,
  _serverEntry: string,
  _installRoot: string,
  _host: SandboxInstallHost,
): Promise<SelfContainedInstall> {
  return { ok: false, reason: 'Native workspace sandboxes are not available on this runtime.' };
}

export async function resolveRunnerEntry(
  _path: Path.Path,
  _localFiles: Pick<PoLocalFileReader, 'realpath'>,
  _modulePath?: string,
): Promise<string> {
  return unsupported();
}

export async function createLoopbackForwarder(
  _hostNetwork: Pick<PoHostNetworkService, 'createLoopbackForwarder'>,
  _port: number,
  _connectGuest: () => Promise<GuestStream>,
): Promise<LoopbackForwarder> {
  return unsupported();
}

export async function readRunnerBootstrap(
  _fs: Pick<SandboxRunnerFs, 'readUtf8'>,
  _configPath: string,
  _tokenPath: string,
): Promise<RunnerBootstrap> {
  return unsupported();
}

export async function createShortSocketDir(
  _hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
): Promise<string> {
  return unsupported();
}

export async function verifyOwnedSocketDir(
  _hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
  _dir: string,
): Promise<boolean> {
  return false;
}

export async function removeShortSocketDir(
  _hostRuntime: Pick<PoHostRuntimeService, 'privateSocketDirectories'>,
  _dir: string,
): Promise<void> {
  return unsupported();
}

export function hostAddresses(_hostProcess: Pick<PoHostProcessService, 'networkInterfaces'>): string[] {
  return unsupported();
}

export async function fileExists(_fs: Pick<SandboxRunnerFs, 'exists'>, _filePath: string): Promise<boolean> {
  return false;
}

export function createSandboxProcessHost(_services: SandboxProcessHostServices): SystemSandboxHost {
  return unsupported();
}
