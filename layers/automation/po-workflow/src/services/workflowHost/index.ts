import type {
  PoExtendedRawProcess,
  PoLocalFileReader,
  PoModuleLoaderService,
  PoProcessSignal,
  PoRawProcessStdio,
} from '@agimon-ai/po-contract';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Layer } from 'effect';
import { lock } from 'proper-lockfile';

import { WorkflowExecutionError, WorkflowLifecycleError } from '../../dataTypes/workflowErrors';
import type { WorkflowProcess, WorkflowSignal } from '../../dataTypes/workflowPlatform';
import { WorkflowHostPort } from '../workflowLayers';
import { PO_WORKFLOW_HOST_CONTRACT } from './contract';
import { NativeTerminalService } from './nativeTerminal';
import { path as portablePath } from './path';
import { connectNativeTerminal, serveNativeTerminal } from './terminalSocket';
import type { WorkflowArtifactFile, WorkflowHost, WorkflowHostOptions } from './type';

export { PO_WORKFLOW_HOST_CONTRACT, PO_WORKFLOW_HOST_SERVICE, PO_WORKFLOW_SESSION_HOST_CONTRACT } from './contract';

const NATIVE_HOST_PROVENANCE = Symbol('@agimon-ai/po-workflow/native-host');
const SUPPORTED_SIGNALS: ReadonlySet<string> = new Set<PoProcessSignal>([
  'SIGINT',
  'SIGTERM',
  'SIGKILL',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
]);

type MarkedWorkflowHost = WorkflowHost & { readonly [NATIVE_HOST_PROVENANCE]?: WorkflowHost };

function isNativeWorkflowHost(host: WorkflowHost): boolean {
  return (host as MarkedWorkflowHost)[NATIVE_HOST_PROVENANCE] === host;
}

function unsupported(capability: string): never {
  throw new WorkflowExecutionError({
    message: `Workflow host operation requires an admitted ${capability} capability.`,
    code: 'WORKFLOW_HOST_UNSUPPORTED',
  });
}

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

function toPoSignal(signal: WorkflowSignal): PoProcessSignal {
  if (!SUPPORTED_SIGNALS.has(signal)) {
    throw new WorkflowExecutionError({
      message: `Unsupported workflow process signal: ${signal}.`,
      code: 'WORKFLOW_HOST_UNSUPPORTED',
    });
  }
  return signal as PoProcessSignal;
}

function wrapSpawnedProcess(child: PoExtendedRawProcess): WorkflowProcess {
  let killed = Boolean(child.killed);
  const proxy: WorkflowProcess = {
    get pid() {
      return child.pid;
    },
    get killed() {
      return Boolean(child.killed ?? killed);
    },
    get stdin() {
      return child.stdin;
    },
    get stdout() {
      return child.stdout;
    },
    get stderr() {
      return child.stderr;
    },
    on: ((event: string, listener: (...args: unknown[]) => void) =>
      (child.on as (event: string, listener: (...args: unknown[]) => void) => unknown)(
        event,
        listener,
      )) as WorkflowProcess['on'],
    once: ((event: string, listener: (...args: unknown[]) => void) =>
      (child.once as (event: string, listener: (...args: unknown[]) => void) => unknown)(
        event,
        listener,
      )) as WorkflowProcess['once'],
    kill(signal) {
      killed = true;
      if (signal === undefined) return child.kill();
      if (typeof signal === 'number') return child.kill();
      return child.kill(toPoSignal(signal));
    },
  };
  return proxy;
}

export function WorkflowHostPortLayer(host: WorkflowHost): Layer.Layer<WorkflowHostPort> {
  return Layer.succeed(WorkflowHostPort, host);
}

/** Factory-created native hosts capture per-root environment and directories. */
export function readBoundWorkflowHost(
  scope: Pick<PoServerScopeService, 'resolve'> | undefined,
): WorkflowHost | undefined {
  const host = scope?.resolve(PO_WORKFLOW_HOST_CONTRACT);
  return host !== undefined && isNativeWorkflowHost(host) ? undefined : host;
}

export function readWorkflowPackageVersion(moduleLoader?: PoModuleLoaderService): string {
  if (!moduleLoader) unsupported('ModuleLoader');
  const requireModule = moduleLoader.createRequire(new URL(import.meta.url));
  return requireModule('@agimon-ai/po-workflow/package.json', (exports) => (exports as { version: string }).version);
}

/** Node implementation of the exceptional native workflow operations, backed by injected Effect capabilities. */
export function createWorkflowHost(options: WorkflowHostOptions): WorkflowHost {
  options = { ...options, environment: Object.freeze({ ...options.environment }) };
  const hostProcess = options.hostProcess;
  const hostRuntime = options.hostRuntime;
  const hostTerminal = options.hostTerminal;
  const hostNetwork = options.hostNetwork;
  const moduleLoader = options.moduleLoader;
  const hostPath = options.path ?? portablePath;

  let shellPath = '/bin/sh';
  if (hostRuntime?.privateSpoolFiles?.assertExecutable) {
    try {
      hostRuntime.privateSpoolFiles.assertExecutable('/bin/zsh');
      shellPath = '/bin/zsh';
    } catch {
      // zsh is optional. POSIX commands still run on minimal Linux hosts.
    }
  }

  const host: WorkflowHost = {
    processId: hostProcess?.pid ?? 1,
    executablePath: hostProcess?.execPath ?? '',
    platform: hostProcess?.platform ?? 'unknown',
    shellPath,
    isElectron: Boolean(hostProcess?.versions?.electron),
    writeStdout: (text) => {
      if (!hostTerminal?.writeStdout) unsupported('HostTerminal');
      hostTerminal.writeStdout(text);
    },
    writeStderr: (text) => {
      if (!hostTerminal?.writeStderr) unsupported('HostTerminal');
      hostTerminal.writeStderr(text);
    },
    onSignal: (signal, listener) => {
      if (!hostProcess?.onSignal) unsupported('HostProcess');
      const poSignal = toPoSignal(signal);
      if (poSignal === 'SIGKILL') unsupported('HostProcess');
      return hostProcess.onSignal(poSignal, listener);
    },
    registries: options.registries,
    createTerminal: (dependencies) => new NativeTerminalService(options, dependencies),
    serveTerminal: (request) => serveNativeTerminal(request, undefined, hostNetwork),
    connectTerminal: () => connectNativeTerminal(undefined, options.invocation, hostNetwork),
    createPrompt: () => {
      if (!hostTerminal?.createLinePrompt) unsupported('HostTerminal');
      return hostTerminal.createLinePrompt();
    },
    importJobTools: (filePath) => {
      if (!moduleLoader) unsupported('ModuleLoader');
      return moduleLoader.importLocal(fileUrlFromPath(filePath, hostPath.sep), (exports) => exports);
    },
    openArtifact: (filePath) => openArtifact(filePath, hostRuntime?.localFiles),
    writeExclusive: (filePath: string, content: string | Uint8Array) => {
      if (!hostRuntime?.localFiles?.writeExclusive) unsupported('HostRuntime.localFiles');
      return hostRuntime.localFiles.writeExclusive(filePath, content, 0o600);
    },
    publishExclusive: (source: string, destination: string) => {
      if (!hostRuntime?.localFiles?.linkExclusive) unsupported('HostRuntime.localFiles');
      return hostRuntime.localFiles.linkExclusive(source, destination);
    },
    acquireRecoveryLock: (filePath: string, lockOptions: Parameters<typeof lock>[1]) => lock(filePath, lockOptions),
    setMode: (filePath: string, mode: number) => {
      if (!hostProcess?.setFileMode) unsupported('HostProcess');
      return hostProcess.setFileMode(filePath, mode);
    },
    spawn: (command: string, args: readonly string[], spawnOptions: Parameters<WorkflowHost['spawn']>[2]) => {
      const spawnExtended = hostRuntime?.spawnExtendedProcess;
      if (!spawnExtended) unsupported('HostRuntime.spawnExtendedProcess');
      const rawStdio = spawnOptions.stdio;
      const stdio: readonly [PoRawProcessStdio, PoRawProcessStdio, PoRawProcessStdio] | undefined =
        rawStdio === undefined ? undefined : typeof rawStdio === 'string' ? [rawStdio, rawStdio, rawStdio] : rawStdio;
      const extendedOptions = {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        ...(stdio !== undefined ? { stdio } : {}),
        ...(spawnOptions.detached !== undefined ? { detached: spawnOptions.detached } : {}),
      };
      if (spawnOptions.shell) {
        const shellExecutable = typeof spawnOptions.shell === 'string' ? spawnOptions.shell : shellPath;
        const shellCommand = args.length === 0 ? command : `${command} ${args.join(' ')}`;
        return wrapSpawnedProcess(spawnExtended(shellExecutable, ['-c', shellCommand], extendedOptions));
      }
      return wrapSpawnedProcess(spawnExtended(command, args, extendedOptions));
    },
    signal: (processId: number, signal: WorkflowSignal | 0) => {
      if (!hostProcess?.kill) unsupported('HostProcess');
      hostProcess.kill(processId, signal === 0 ? 0 : toPoSignal(signal));
    },
    inspectProcesses: (columns: 'command' | 'parents' | 'groups' | 'identity', processId?: number) => {
      if (!hostProcess?.execFileSync) unsupported('HostProcess');
      const args =
        columns === 'command' || columns === 'identity'
          ? ['-p', String(processId), '-o', columns === 'identity' ? 'lstart=,command=' : 'command=']
          : ['-axo', columns === 'parents' ? 'pid=,ppid=' : 'pid=,pgid='];
      return hostProcess.execFileSync('ps', args, {
        cwd: options.cwd,
        env: { ...options.environment, LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    },
    readTerminalState: () => {
      if (!hostProcess?.execFileSync) return undefined;
      try {
        return hostProcess
          .execFileSync('stty', ['-g'], {
            cwd: options.cwd,
            env: options.environment,
            stdio: ['inherit', 'pipe', 'ignore'],
          })
          .trim();
      } catch {
        return undefined;
      }
    },
    restoreTerminalState: (state?: string) => {
      if (state) {
        if (!hostProcess?.execFileSync) unsupported('HostProcess');
        hostProcess.execFileSync('stty', [state], {
          cwd: options.cwd,
          env: options.environment,
          stdio: ['inherit', 'ignore', 'ignore'],
        });
      }
      if (hostTerminal?.isStdoutTTY) hostTerminal.writeStdout?.('\x1b[0m\x1b[?25h\x1b[?1049l');
    },
  };
  Object.defineProperty(host, NATIVE_HOST_PROVENANCE, {
    value: host,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(host);
}

async function openArtifact(
  filePath: string,
  localFiles?: PoLocalFileReader,
): Promise<WorkflowArtifactFile | undefined> {
  if (!localFiles?.openNoFollow) unsupported('HostRuntime.localFiles');
  let file: Awaited<ReturnType<NonNullable<PoLocalFileReader['openNoFollow']>>>;
  try {
    file = await localFiles.openNoFollow(filePath);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String((error as { code?: unknown }).code))
    )
      return undefined;
    throw error;
  }
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await file.close();
  };
  try {
    const snapshot = await file.stat();
    if (!snapshot.isFile()) {
      await close();
      return undefined;
    }
    const identity = (stat: typeof snapshot): string =>
      `"${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`;
    const version = identity(snapshot);
    const unchanged = async (): Promise<boolean> => !closed && identity(await file.stat()) === version;
    const readRange = async (start: number, end: number): Promise<Uint8Array | undefined> => {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end >= snapshot.size
      )
        return undefined;
      if (!(await unchanged())) return undefined;
      const bytes = new Uint8Array(end - start + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const read = await file.read(bytes, offset, bytes.length - offset, start + offset);
        if (read.bytesRead === 0) return undefined;
        offset += read.bytesRead;
      }
      return (await unchanged()) ? bytes : undefined;
    };
    return {
      size: snapshot.size,
      modifiedAt: new Date(snapshot.mtimeMs).toUTCString(),
      version,
      readRange,
      stream: (start, end) => {
        let position = start;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (position > end) {
                if (!(await unchanged()))
                  throw new WorkflowLifecycleError({
                    message: 'Workflow artifact changed while streaming.',
                    code: 'WORKFLOW_ARTIFACT_CHANGED',
                  });
                await close();
                controller.close();
                return;
              }
              const next = Math.min(end, position + 65_536 - 1);
              const bytes = await readRange(position, next);
              if (bytes === undefined)
                throw new WorkflowLifecycleError({
                  message: 'Workflow artifact changed while streaming.',
                  code: 'WORKFLOW_ARTIFACT_CHANGED',
                });
              position = next + 1;
              controller.enqueue(bytes);
            } catch (error) {
              await close();
              controller.error(error);
            }
          },
          cancel: close,
        });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
