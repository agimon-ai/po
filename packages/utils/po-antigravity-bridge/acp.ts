// Spawns the Antigravity ACP server and opens a client connection to it:
// initialize, authenticate when a method is configured, then hand back the agent context.

import * as acp from '@agentclientprotocol/sdk';

import { debug, warn } from './debug.js';
import type { BridgeFileSystem } from './fs.js';
import { removeSessionArtifacts } from './home.js';

export interface AgyHandlers {
  onUpdate(params: acp.SessionNotification): void;
  onPermission(params: acp.RequestPermissionRequest): acp.RequestPermissionResponse;
  onExit(error: Error): void;
}

export interface AgyProcessSpawnRequest {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface AgyChildProcess {
  readonly pid: number | undefined;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array>;
  onError(listener: (error: Error & { code?: string }) => void): void;
  onceExit(listener: (code: number | null, signal: string | null) => void): void;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): boolean;
}

export type AgyProcessSpawner = (request: AgyProcessSpawnRequest) => AgyChildProcess;

export interface AgyConnection {
  agent: acp.ClientContext;
  init: acp.InitializeResponse;
  child: AgyChildProcess;
  close(graceMs?: number): Promise<void>;
}

export interface SpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** Sent as `authenticate` when set. Unset reuses agy's stored sign-in, whatever method made it. */
  authMethod?: string;
}

export async function connectAgy(
  options: SpawnOptions,
  handlers: AgyHandlers,
  spawnProcess: AgyProcessSpawner,
): Promise<AgyConnection> {
  const child = spawnProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
  });
  let exited = false;
  let rejectExit!: (error: Error) => void;
  const exit = new Promise<never>((_, reject) => (rejectExit = reject));
  const stopped = new Promise<void>((resolve) => {
    child.onError((error: Error & { code?: string }) => {
      if (child.pid === undefined) {
        exited = true;
        resolve();
      }
      rejectExit(
        error.code === 'ENOENT'
          ? new Error(
              `Antigravity CLI not found: ${options.command}. Install agy or set "command" in antigravity-bridge.json.`,
            )
          : error,
      );
    });
    child.onceExit((code, signal) => {
      exited = true;
      resolve();
      rejectExit(new Error(`Antigravity CLI exited (${signal ?? `code ${code}`})`));
    });
  });
  void exit.catch((error: Error) => handlers.onExit(error));
  if (child.stderr) {
    const stderr = child.stderr;
    void (async () => {
      const decoder = new TextDecoder();
      const reader = stderr.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          debug('[agy stderr]', decoder.decode(value, { stream: true }));
        }
        const tail = decoder.decode();
        if (tail) debug('[agy stderr]', tail);
      } catch {
        // Ignore stderr teardown errors when the child fails to start or exits.
      } finally {
        reader.releaseLock();
      }
    })();
  }

  const stream = acp.ndJsonStream(child.stdin, child.stdout);
  const connection = acp
    .client({ name: 'po-antigravity-bridge' })
    .onNotification('session/update', ({ params }) => handlers.onUpdate(params))
    .onRequest('session/request_permission', ({ params }) => handlers.onPermission(params))
    .onRequest('*', ({ method }) => {
      throw acp.RequestError.methodNotFound(method);
    })
    .connect(stream);
  let closing: Promise<void> | undefined;
  const close = (graceMs = 1_000) =>
    (closing ??= (async () => {
      connection.close();
      if (exited) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (!exited) child.kill('SIGKILL');
      }, graceMs);
      try {
        await stopped;
      } finally {
        clearTimeout(timer);
      }
    })());
  void connection.closed.then(() => {
    if (!closing && !exited) rejectExit(new Error('Antigravity ACP transport closed'));
  });
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  const startup = new Promise<never>((_, reject) => {
    startupTimer = setTimeout(() => reject(new Error('Antigravity ACP startup timed out')), 30_000);
  });
  try {
    const init = await Promise.race([
      connection.agent.request('initialize', {
        protocolVersion: acp.PROTOCOL_VERSION,
        // Pi owns files and commands: Antigravity gets no client file or terminal access.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'po-antigravity-bridge', version: '1.0.0' },
      }),
      exit,
      startup,
    ]);
    // Always authenticating with one method forced a fresh browser login whenever the
    // stored sign-in came from another method (such as a GCP project), and that login
    // replaced it for plain agy too.
    if (options.authMethod) {
      try {
        await Promise.race([connection.agent.request('authenticate', { methodId: options.authMethod }), exit, startup]);
      } catch (error) {
        throw new Error(
          `Antigravity sign-in failed (${options.authMethod}): ${error instanceof Error ? error.message : String(error)}. Run \`agy\` once to sign in.`,
        );
      }
    }
    return { agent: connection.agent, init, child, close };
  } catch (error) {
    await close();
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(startupTimer);
  }
}

export function deniedPermission(params: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  const option = params.options.find((entry) => entry.kind === 'reject_once');
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
}

type SessionSink = Omit<AgyHandlers, 'onExit'>;
/** Upper bound for an ACP session/close round trip; a stuck agy must not hold up retirement. */
export const BridgeCloseTimeoutMs = 1_000;
let nextGeneration = 0;

/** Only transport and cleanup are shared. ACP IDs belong to this connection generation. */
export class FolderProcess {
  readonly generation = ++nextGeneration;
  readonly connection: Promise<AgyConnection>;
  private readonly sessions = new Map<string, SessionSink>();
  private readonly sessionIds = new Set<string>();
  private readonly listeners = new Set<(error: Error) => void>();
  private lost: Error | undefined;
  private closing: Promise<void> | undefined;
  private exited = false;
  draining = false;

  constructor(
    options: SpawnOptions,
    readonly home: string | undefined,
    spawnProcess: AgyProcessSpawner,
    private readonly fs?: Pick<BridgeFileSystem, 'lstatSync' | 'rmSync' | 'join'>,
  ) {
    this.connection = connectAgy(
      options,
      {
        onUpdate: (params) => this.sessions.get(params.sessionId)?.onUpdate(params),
        onPermission: (params) => this.sessions.get(params.sessionId)?.onPermission(params) ?? deniedPermission(params),
        onExit: (error) => this.lose(error),
      },
      spawnProcess,
    );
  }

  onLost(listener: (error: Error) => void): () => void {
    if (this.lost) listener(this.lost);
    else this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  trackSession(id: string): boolean {
    if (this.sessionIds.has(id)) return false;
    this.sessionIds.add(id);
    if (this.exited) this.forget(id);
    return true;
  }

  attachSession(id: string, sink: SessionSink): boolean {
    if (this.lost || this.sessions.has(id)) return false;
    this.sessions.set(id, sink);
    return true;
  }

  detachSession(id: string): void {
    this.sessions.delete(id);
  }

  async closeAcpSession(conn: AgyConnection, id: string, timeoutMs = BridgeCloseTimeoutMs): Promise<boolean> {
    if (this.lost || !conn.init.agentCapabilities?.sessionCapabilities?.close) return false;
    const abort = AbortSignal.timeout(timeoutMs);
    try {
      await conn.agent.request('session/close', { sessionId: id }, { cancellationSignal: abort });
    } catch (error) {
      warn('session/close failed', error);
      return false;
    }
    this.forget(id);
    return true;
  }

  drain(): void {
    this.draining = true;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.connection
      .then(
        (conn) => conn.close(),
        (error) => {
          // Failed startup already reaped its own child before rejecting.
          warn('Antigravity connection never opened', error);
        },
      )
      .then(() => {
        this.exited = true;
        for (const id of this.sessionIds) this.forget(id);
      });
    this.lose(new Error('Antigravity ACP process closed'));
    return this.closing;
  }

  private lose(error: Error): void {
    if (this.lost) return;
    this.lost = error;
    this.drain();
    this.sessions.clear();
    for (const listener of this.listeners) listener(error);
    this.listeners.clear();
    void this.close();
  }

  private forget(id: string): void {
    if (!this.sessionIds.delete(id) || !this.home || !this.fs) return;
    try {
      removeSessionArtifacts(this.fs, this.home, id);
    } catch (error) {
      warn('session cleanup failed', error);
    }
  }
}
