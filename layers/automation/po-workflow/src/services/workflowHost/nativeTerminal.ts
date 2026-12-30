/**
 * Terminal hosting for workflow runs through RMUX.
 *
 * DESIGN PATTERNS:
 * - RMUX owns the pseudo terminal, screen state, input, and process lifetime
 * - Platform payloads are optional and resolved at runtime, with PATH fallback
 * - The existing NativeTerminalService API remains stable for consumers
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 * - No top-level import of a platform payload package
 */

import type { PoExtendedProcessSpawner, PoHostProcessService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { CommandRun, RMUX } from '@rmux/sdk';
import { Deferred, Effect, Exit, type Path } from 'effect';

import {
  WorkflowConfigurationError,
  WorkflowExecutionError,
  WorkflowLifecycleError,
} from '../../dataTypes/workflowErrors';
import { terminalSocketPath } from '../NativeTerminalService/terminalSocket';
import type {
  NativeTerminalDependencies,
  NativeTerminalSpawnInput,
  NativeTerminalViewer,
  RmuxTerminalClient,
  RmuxTerminalPane,
  WorkflowNativeTerminal,
} from '../NativeTerminalService/types';
import { runWorkflowBoundary } from '../workflowInvocation';
import { workflowPromise } from '../workflowRuntime';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import { path as portablePath } from './path';
import type { WorkflowHostOptions } from './type';

const EXECUTABLE_MODE = 0o755;
const EXECUTABLE_BITS = 0o111;
const VENDOR_DIRECTORY = 'vendor';
const FALLBACK_COLUMNS = 120;
const FALLBACK_ROWS = 40;
const PANE_PID_FORMAT = '#{pane_pid}';
const PANE_STATE_FORMAT = '#{pane_dead}:#{pane_dead_status}';
const POLL_MS = 100;
const RMUX_BINARY_ENV = 'AGIMON_RMUX_BINARY';
const RMUX_SOCKET_NAME = 'agimon-workflow-mcp';
const ENV_COMMAND = '/usr/bin/env';
// Waits for the gate, loads the run's environment and deletes it, then becomes the command.
const GATE_SCRIPT = 'while [ ! -e "$1" ]; do sleep 0.01; done; . "$2"; rm -f "$2"; shift 2; exec "$@"';
const ENVIRONMENT_FILE = 'environment';
const PRIVATE_FILE_MODE = 0o600;
/** Names a POSIX shell can export; any other name stays on the env command line. */
const SHELL_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TERMINAL_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' } as const;

const PACKAGE_BY_PLATFORM: Readonly<Record<string, string>> = {
  'darwin-arm64': '@agimon-ai/rmux-darwin-arm64',
  'darwin-x64': '@agimon-ai/rmux-darwin-x64',
  'linux-arm64': '@agimon-ai/rmux-linux-arm64',
  'linux-x64': '@agimon-ai/rmux-linux-x64',
};

interface HostedRun {
  pane: RmuxTerminalPane;
  sessionName: string;
  exited: boolean;
  exitCode?: number;
  viewers: Set<object>;
  ended: Promise<number>;
  stop: Deferred.Deferred<void>;
}

function defaultGeometry(options: WorkflowHostOptions): { columns: number; rows: number } {
  const size = options.hostTerminal?.stdoutSize?.();
  return {
    columns: size?.columns || FALLBACK_COLUMNS,
    rows: size?.rows || FALLBACK_ROWS,
  };
}

function bundledBinary(options: WorkflowHostOptions): string | undefined {
  const hostProcess = options.hostProcess;
  const moduleLoader = options.moduleLoader;
  if (!hostProcess?.arch || !moduleLoader) return undefined;
  const packageName = PACKAGE_BY_PLATFORM[`${hostProcess.platform}-${hostProcess.arch}`];
  if (!packageName) return undefined;
  const hostPath = options.path ?? portablePath;
  try {
    const manifest = moduleLoader.resolve(`${packageName}/package.json`, new URL(import.meta.url));
    return hostPath.join(hostPath.dirname(manifest), VENDOR_DIRECTORY, 'bin', 'rmux');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      const detail = error instanceof Error ? error.name : typeof error;
      void options.invocation?.runExit(
        Effect.logWarning(`[po-workflow] Failed to resolve optional RMUX package ${packageName} (${detail}).`),
      );
    }
    return undefined;
  }
}

async function listFilesRecursive(
  fs: FileSystem,
  hostPath: Pick<Path.Path, 'join'>,
  directory: string,
): Promise<string[]> {
  const entries = getOrThrow(await fs.listDir(directory, BACKGROUND_CONTEXT));
  const files: string[] = [];
  for (const entry of entries) {
    const target = hostPath.join(directory, entry.name);
    const info = getOrThrow(await fs.fileInfo(target, BACKGROUND_CONTEXT));
    if (info.kind === 'directory') files.push(...(await listFilesRecursive(fs, hostPath, target)));
    else if (info.kind === 'file') files.push(target);
  }
  return files;
}

/**
 * Make the bundled payload runnable before RMUX is asked for anything.
 *
 * The prebuilt packages reach npm with plain 0644 files. Restoring the
 * executable bit on the launcher alone is not enough: rmux execs
 * `bin/rmux-daemon` and `libexec/rmux/rmux` itself and fails on the first with
 * a permission error, so every file the vendor tree ships is restored. A
 * stand-alone override outside a vendor tree only gets itself restored, and a
 * file that is already executable is left alone, since chmod on a binary
 * someone else owns would throw and drop a usable candidate.
 */
export async function ensureExecutablePayload(
  binary: string,
  capabilities?: {
    readonly fs?: FileSystem;
    readonly hostProcess?: Pick<PoHostProcessService, 'fileMode' | 'setFileMode'>;
    readonly path?: Path.Path;
  },
): Promise<void> {
  const hostProcess = capabilities?.hostProcess;
  if (!hostProcess?.fileMode || !hostProcess.setFileMode) {
    throw new WorkflowConfigurationError({
      message: 'Restoring RMUX executable permissions requires an admitted HostProcess capability.',
      code: 'WORKFLOW_HOST_UNSUPPORTED',
    });
  }
  const hostPath = capabilities?.path ?? portablePath;
  const vendor = hostPath.resolve(hostPath.dirname(binary), '..');
  let payload: string[];
  if (hostPath.basename(vendor) === VENDOR_DIRECTORY) {
    if (!capabilities?.fs) {
      throw new WorkflowConfigurationError({
        message: 'Scanning RMUX vendor payload requires an admitted FileSystem capability.',
        code: 'WORKFLOW_HOST_UNSUPPORTED',
      });
    }
    payload = await listFilesRecursive(capabilities.fs, hostPath, vendor);
  } else {
    payload = [binary];
  }
  for (const file of payload) {
    if (((await hostProcess.fileMode(file)) & EXECUTABLE_BITS) === 0) {
      await hostProcess.setFileMode(file, EXECUTABLE_MODE);
    }
  }
}

async function createDefaultClient(options: WorkflowHostOptions): Promise<RmuxTerminalClient | undefined> {
  const spawnExtended = options.hostRuntime?.spawnExtendedProcess;
  if (!spawnExtended) return undefined;
  const candidates = [options.environment[RMUX_BINARY_ENV], bundledBinary(options), 'rmux'].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  for (const binary of candidates) {
    try {
      if (binary !== 'rmux') {
        await ensureExecutablePayload(binary, {
          fs: options.fs,
          hostProcess: options.hostProcess,
          path: options.path,
        });
      }
      const environment = Object.fromEntries(
        Object.entries(options.environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      const client = new RMUX({ binary, socketName: RMUX_SOCKET_NAME, cwd: options.cwd, env: environment });
      // The SDK's default command runner merges process.env. Keep its handles and
      // compatibility checks, but run each command with the admitted environment.
      client.cmd = async (...arguments_) => {
        const last = arguments_.at(-1);
        const check = typeof last === 'object' ? last.check === true : false;
        const args = (typeof last === 'object' ? arguments_.slice(0, -1) : arguments_).map(String);
        const argv = ['-L', RMUX_SOCKET_NAME, ...args];
        const completed = await runWorkflowBoundary(
          options.invocation ?? createUnmountedWorkflowInvocation(),
          'rmux',
          runRmux(spawnExtended, binary, argv, options.cwd, environment),
        );
        const run = new CommandRun([binary, ...argv], completed.code, completed.stdout, completed.stderr);
        return check ? run.checkReturnCode() : run;
      };
      await client.capabilities();
      return client;
    } catch (error) {
      const detail = error instanceof Error ? error.name : typeof error;
      void options.invocation?.runExit(
        Effect.logWarning(`[po-workflow] RMUX candidate failed (${binary}, ${detail}).`),
      );
      continue;
    }
  }
  return undefined;
}

/** Single-quotes a value for POSIX sh, which keeps newlines and every other byte literal. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The run's environment, split into a script the pane sources and the few
 * assignments a shell cannot export.
 *
 * Passing the whole environment as arguments to RMUX's new-session breaks once
 * a host adds its own variables: RMUX refuses the command as too long. It also
 * puts every value, secrets included, into the process table. The script is
 * written to the run's private gate directory instead and deleted as soon as
 * the pane has read it.
 */
function environmentScript(env: Record<string, string>): { script: string; unexportable: string[] } {
  const entries = Object.entries({ ...env, ...TERMINAL_ENV }).sort(([left], [right]) => left.localeCompare(right));
  const exported = entries.filter(([name]) => SHELL_VARIABLE_NAME.test(name));
  return {
    script: exported.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join(''),
    unexportable: entries
      .filter(([name]) => !SHELL_VARIABLE_NAME.test(name))
      .map(([name, value]) => `${name}=${value}`),
  };
}

function panePid(stdout: string): number {
  const pid = Number(stdout.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new WorkflowExecutionError({
      message: `RMUX returned an invalid pane pid: ${JSON.stringify(stdout)}`,
      code: 'WORKFLOW_TERMINAL_INVALID_PID',
    });
  }
  return pid;
}

function waitForRunEnd(client: RmuxTerminalClient, target: string) {
  return Effect.gen(function* () {
    while (true) {
      const result = yield* workflowPromise(() =>
        client.cmd('display-message', '-p', '-t', target, PANE_STATE_FORMAT, { check: true }),
      );
      const [dead, status] = result.stdout.trim().split(':', 2);
      if (dead === '1') {
        const code = Number(status || 0);
        return Number.isInteger(code) ? code : 0;
      }
      yield* Effect.sleep(POLL_MS);
    }
  });
}

function screenLines(screen: string): string[] {
  const lines = screen.split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  return lines;
}

/**
 * Hosts workflow runs in RMUX while preserving the package's existing terminal
 * socket contract for callers in another process.
 */
export class NativeTerminalService implements WorkflowNativeTerminal {
  private readonly runs = new Map<string, HostedRun>();
  private clientPromise?: Promise<RmuxTerminalClient | undefined>;

  constructor(
    private readonly options: WorkflowHostOptions,
    private readonly dependencies: NativeTerminalDependencies = {},
  ) {}

  private client(): Promise<RmuxTerminalClient | undefined> {
    this.clientPromise ??= this.dependencies.createClient?.() ?? createDefaultClient(this.options);
    return this.clientPromise;
  }

  async available(): Promise<boolean> {
    return Boolean(await this.client());
  }

  async spawn(input: NativeTerminalSpawnInput): Promise<{ pid: number }> {
    const client = await this.client();
    if (!client)
      throw new WorkflowExecutionError({
        message: 'Terminal hosting is unavailable: RMUX did not load.',
        code: 'WORKFLOW_TERMINAL_UNAVAILABLE',
      });

    const { columns, rows } = defaultGeometry(this.options);
    if (!this.options.temporaryDirectory)
      throw new WorkflowConfigurationError({
        message: 'Native workflow terminals require an admitted temporary directory.',
        code: 'WORKFLOW_TERMINAL_TEMP_DIR_REQUIRED',
      });
    const hostPath = this.options.path ?? portablePath;
    const fs = this.options.fs;
    const spool = this.options.hostRuntime?.privateSpoolFiles;
    const hostProcess = this.options.hostProcess;
    let gateDirectory: string;
    if (spool) {
      gateDirectory = spool.createPrivateTempDirectory('workflow-mcp-rmux-', this.options.temporaryDirectory);
    } else if (fs) {
      gateDirectory = hostPath.join(this.options.temporaryDirectory, `workflow-mcp-rmux-${crypto.randomUUID()}`);
      getOrThrow(await fs.createDir(gateDirectory, { recursive: true }, BACKGROUND_CONTEXT));
      if (hostProcess?.setFileMode) await hostProcess.setFileMode(gateDirectory, 0o700);
    } else {
      throw new WorkflowConfigurationError({
        message: 'Native workflow terminals require an admitted FileSystem or PrivateSpoolFiles capability.',
        code: 'WORKFLOW_HOST_UNSUPPORTED',
      });
    }
    const writeGateFile = async (filePath: string, content: string): Promise<void> => {
      if (spool) {
        spool.writePrivateFile(filePath, content);
        return;
      }
      if (!fs) {
        throw new WorkflowConfigurationError({
          message: 'Native workflow terminals require an admitted FileSystem capability.',
          code: 'WORKFLOW_HOST_UNSUPPORTED',
        });
      }
      getOrThrow(await fs.writeFile(filePath, content, BACKGROUND_CONTEXT));
      if (hostProcess?.setFileMode) await hostProcess.setFileMode(filePath, PRIVATE_FILE_MODE);
    };
    const removeGateDir = async (): Promise<void> => {
      if (spool) {
        spool.removeDirectory(gateDirectory);
        return;
      }
      if (fs) {
        getOrThrow(await fs.remove(gateDirectory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      }
    };
    const gate = hostPath.join(gateDirectory, 'start');
    const environmentFile = hostPath.join(gateDirectory, ENVIRONMENT_FILE);
    const environment = environmentScript(input.env);
    let created = false;
    let released = false;
    try {
      await writeGateFile(environmentFile, environment.script);
      const opened = await client.cmd(
        'new-session',
        '-d',
        '-P',
        '-F',
        PANE_PID_FORMAT,
        '-s',
        input.runKey,
        '-c',
        input.cwd,
        '-x',
        columns,
        '-y',
        rows,
        '/usr/bin/env',
        '-i',
        '/bin/sh',
        '-c',
        GATE_SCRIPT,
        'workflow-mcp-gate',
        gate,
        environmentFile,
        ENV_COMMAND,
        ...environment.unexportable,
        input.command,
        ...input.args,
        { check: true },
      );
      created = true;
      const pid = panePid(opened.stdout);
      await client.cmd('set-option', '-t', input.runKey, 'remain-on-exit', 'on', { check: true });
      const pane = client.session(input.runKey).pane(0, 0);
      const stop = Deferred.makeUnsafe<void>();
      const hosted: HostedRun = {
        pane,
        sessionName: input.runKey,
        exited: false,
        viewers: new Set(),
        ended: Promise.resolve(0),
        stop,
      };
      await writeGateFile(gate, '');
      hosted.ended = runWorkflowBoundary(
        this.options.invocation ?? createUnmountedWorkflowInvocation(),
        'host.terminal_poll',
        Effect.raceFirst(waitForRunEnd(client, input.runKey), Effect.as(Deferred.await(stop), 0)),
        { detached: true },
      )
        .then((code) => {
          hosted.exited = true;
          hosted.exitCode = code;
          return code;
        })
        .finally(() => removeGateDir());
      released = true;
      this.runs.set(input.runKey, hosted);
      return { pid };
    } catch (error) {
      if (created) {
        try {
          await client.session(input.runKey).kill();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], `RMUX setup and pane cleanup failed: ${String(error)}`);
        }
      }
      throw error;
    } finally {
      if (!released) await removeGateDir();
    }
  }

  isHosted(runKey: string): boolean {
    return this.runs.has(runKey);
  }

  exitOf(runKey: string): { exited: boolean; exitCode?: number } | undefined {
    const hosted = this.runs.get(runKey);
    if (!hosted) return undefined;
    return { exited: hosted.exited, ...(hosted.exitCode === undefined ? {} : { exitCode: hosted.exitCode }) };
  }

  ended(runKey: string): Promise<number> {
    return this.runs.get(runKey)?.ended ?? Promise.resolve(0);
  }

  viewerCount(runKey: string): number {
    return this.runs.get(runKey)?.viewers.size ?? 0;
  }

  async attach(runKey: string, columns: number, rows: number): Promise<NativeTerminalViewer> {
    const hosted = this.runs.get(runKey);
    if (!hosted)
      throw new WorkflowLifecycleError({
        message: `No RMUX-hosted workflow run matches ${JSON.stringify(runKey)}.`,
        code: 'WORKFLOW_TERMINAL_UNKNOWN',
      });

    const viewer = {};
    hosted.viewers.add(viewer);
    await hosted.pane.resize({ width: columns, height: rows });

    return {
      snapshot: async () => screenLines(await hosted.pane.captureText()),
      resize: async (nextColumns, nextRows) => {
        await hosted.pane.resize({ width: nextColumns, height: nextRows });
      },
      write: async (data) => {
        if (!hosted.exited) await hosted.pane.sendText(data);
      },
      detach: () => {
        hosted.viewers.delete(viewer);
      },
    };
  }

  async kill(runKey: string): Promise<void> {
    const hosted = this.runs.get(runKey);
    if (!hosted) return;
    Deferred.doneUnsafe(hosted.stop, Exit.void);
    const client = await this.client();
    await client?.session(hosted.sessionName).kill();
    hosted.viewers.clear();
    this.runs.delete(runKey);
  }

  /** Reap panes owned by an earlier host, including pre-upgrade socket-only refs. */
  async killRunPanes(runId: string | undefined, paneRefs: readonly string[]): Promise<void> {
    const client = await this.client();
    if (!client) return;
    let sessions: Array<{ session_name?: unknown }>;
    try {
      sessions = await client.listSessions();
    } catch (error) {
      // A missing endpoint has no surviving panes. Other failures must fence replay.
      if (/no server running|failed to connect|connection refused|no such file/i.test(String(error))) return;
      throw error;
    }
    for (const { session_name: name } of sessions) {
      if (typeof name !== 'string')
        throw new WorkflowExecutionError({
          message: 'RMUX returned a session without a name.',
          code: 'WORKFLOW_TERMINAL_INVALID_SESSION',
        });
      const matchesRef =
        this.options.temporaryDirectory !== undefined &&
        paneRefs.includes(
          terminalSocketPath(
            'po-workflow-steps',
            name,
            this.options.temporaryDirectory,
            this.options.environment.TMPDIR,
          ),
        );
      if ((runId !== undefined && name.startsWith(`workflow-${runId}-`)) || matchesRef) {
        const hosted = this.runs.get(name);
        if (hosted) Deferred.doneUnsafe(hosted.stop, Exit.void);
        await client.session(name).kill();
        hosted?.viewers.clear();
        this.runs.delete(name);
      }
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((runKey) => this.kill(runKey)));
  }
}

function runRmux(
  spawnExtended: PoExtendedProcessSpawner,
  binary: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Effect.Effect<{ code: number; stdout: string; stderr: string }, Error> {
  return Effect.callback<{ code: number; stdout: string; stderr: string }, Error>((resume) => {
    const child = spawnExtended(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();
    let stdout = '';
    let stderr = '';
    const onStdout = (chunk: Uint8Array): void => {
      stdout += stdoutDecoder.decode(chunk, { stream: true });
    };
    const onStderr = (chunk: Uint8Array): void => {
      stderr += stderrDecoder.decode(chunk, { stream: true });
    };
    const cleanup = (): void => {
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);
    };
    const onError = (error: Error): void => {
      cleanup();
      resume(Effect.fail(error));
    };
    const onClose = (code: number | null): void => {
      cleanup();
      stdout += stdoutDecoder.decode();
      stderr += stderrDecoder.decode();
      resume(Effect.succeed({ code: code ?? 1, stdout, stderr }));
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onClose);
    return Effect.sync(() => {
      cleanup();
      child.kill();
    });
  });
}
