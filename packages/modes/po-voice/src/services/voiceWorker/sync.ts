import type { PoModuleLoaderService } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect } from 'effect';

import { rethrowVoiceCause, voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import { type TurnSpoolFiles, whisperRuntimeFromSpool } from '../fileTurnSpool/sync';
import type { HostExtendedProcessSpawner } from '../infrastructure';
import type { SileroPath, SileroRuntime } from '../silero/sync';
import { createConsoleVoiceLogger, parseVoiceLogLevel, type VoiceLogger, type VoiceLogLevel } from '../voiceLogger';
import { connectVoiceWorkerMedia, type VoiceWorkerMediaPort } from '../voiceWorkerMedia/sync';
import { VoiceWorkerPipeline } from '../voiceWorkerPipeline/sync';
import {
  parseVoiceWorkerCommand,
  type VoiceWorkerCommand,
  type VoiceWorkerEvent,
  type VoiceWorkerEventPayload,
  VOICE_WORKER_PROTOCOL_VERSION,
} from '../voiceWorkerProtocol';
import type { WhisperRuntime } from '../whisper';

// Worker threads have their own event loop, not a session invocation.
const receiveCommand = Effect.runForkWith(Context.empty());
const invokeHook = (hook: () => Promise<void> | void) =>
  Effect.tryPromise({
    try: () => Promise.resolve(hook()),
    catch: voiceBoundaryFailure,
  });
const HEARTBEAT_INTERVAL_MS = 1_000;

export type VoiceWorkerPublish = (event: VoiceWorkerEventPayload) => void;

export interface VoiceWorkerRuntimeHooks {
  initialize?(
    command: Extract<VoiceWorkerCommand, { kind: 'initialize' }>,
    publish: VoiceWorkerPublish,
  ): Promise<void> | void;
  capabilities?(): readonly string[];
  handle(
    command: Exclude<VoiceWorkerCommand, { kind: 'initialize' | 'shutdown' }>,
    publish: VoiceWorkerPublish,
  ): Promise<void> | void;
  shutdown(reason: 'session-shutdown' | 'extension-dispose'): Promise<void> | void;
}

export interface VoiceWorkerRuntimeHandle {
  dispose(): Promise<void>;
}

export interface VoiceWorkerMessagePort {
  on(event: 'message', listener: (value: unknown) => void): this;
  off(event: 'message', listener: (value: unknown) => void): this;
  once?(event: 'close', listener: () => void): unknown;
  postMessage(value: VoiceWorkerEvent): void;
  close(): void;
}

function errorCode(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.replace(/[^a-z0-9]+/giu, '_').toLowerCase();
  return 'voice_worker_command_failed';
}

function invalidControlMessageCode(error: unknown): string {
  if (!(error instanceof Error)) return 'invalid_control_message';
  if (error.message.startsWith('Unsupported voice worker protocol version:'))
    return 'invalid_control_message_protocol_version';
  const field = /^(?:Unexpected voice worker message field:|Voice worker field) ([a-zA-Z0-9_-]+)/u.exec(
    error.message,
  )?.[1];
  if (field) return `invalid_control_message_${field.replace(/[^a-z0-9]+/giu, '_').toLowerCase()}`;
  if (error.message.startsWith('Unsupported voice worker command:')) return 'invalid_control_message_command';
  if (error.message.includes('binary audio data')) return 'invalid_control_message_binary_audio';
  return 'invalid_control_message';
}

export function startVoiceWorker(
  port: VoiceWorkerMessagePort,
  hooks: VoiceWorkerRuntimeHooks,
): VoiceWorkerRuntimeHandle {
  if (!port) throw new Error('Voice worker requires a parent MessagePort.');

  const startedAt = Date.now();
  let eventSequence = 0;
  let initialized = false;
  let initializing = false;
  let disposed = false;
  let lastCommandSequence = -1;
  const lifetime = new AbortController();
  let disposePromise: Promise<void> | undefined;

  const publish = (event: VoiceWorkerEventPayload): void => {
    if (disposed) return;
    port.postMessage({
      ...event,
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: eventSequence,
    } as VoiceWorkerEvent);
    eventSequence += 1;
  };

  const dispose = (reason: 'session-shutdown' | 'extension-dispose' = 'extension-dispose'): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposed = true;
    lifetime.abort();
    port.off('message', onMessage);
    disposePromise = Effect.runPromiseWith(Context.empty())(
      invokeHook(() => hooks.shutdown(reason)).pipe(Effect.ensuring(Effect.sync(() => port.close()))),
    ).catch(rethrowVoiceCause);
    return disposePromise;
  };

  const onMessage = (value: unknown): void => {
    let command: VoiceWorkerCommand;
    try {
      command = parseVoiceWorkerCommand(value);
    } catch (error) {
      publish({ kind: 'failure', code: invalidControlMessageCode(error), recoverable: true });
      return;
    }

    if (command.sequence <= lastCommandSequence) {
      publish({ kind: 'failure', code: 'non_monotonic_sequence', recoverable: true });
      return;
    }
    lastCommandSequence = command.sequence;

    if (command.kind === 'initialize') {
      if (initialized || initializing) {
        publish({ kind: 'failure', code: 'already_initialized', recoverable: true });
        return;
      }
      initializing = true;
      receiveCommand(
        invokeHook(() => hooks.initialize?.(command, publish)).pipe(
          Effect.matchEffect({
            onSuccess: () =>
              Effect.gen(function* () {
                initializing = false;
                if (disposed) return;
                initialized = true;
                publish({
                  kind: 'ready',
                  capabilities: [...(hooks.capabilities?.() ?? ['capture', 'transcription', 'durable-spool'])],
                });
                // Keep Node's unref behavior while binding interval cleanup to the port lifetime.
                yield* Effect.acquireRelease(
                  Effect.sync(() =>
                    setInterval(() => {
                      publish({ kind: 'heartbeat', workerUptimeMs: Math.max(0, Date.now() - startedAt) });
                    }, HEARTBEAT_INTERVAL_MS).unref(),
                  ),
                  (timer) => Effect.sync(() => clearInterval(timer)),
                );
                return yield* Effect.never;
              }),
            onFailure: () =>
              Effect.sync(() => {
                initializing = false;
                if (!disposed) publish({ kind: 'failure', code: 'initialization_failed', recoverable: false });
              }),
          }),
          Effect.scoped,
        ),
        { signal: lifetime.signal },
      );
      return;
    }

    if (command.kind === 'shutdown') {
      void dispose(command.reason).catch(() => {
        process.exitCode = 1;
      });
      return;
    }
    if (!initialized) {
      publish({ kind: 'failure', code: 'not_initialized', recoverable: true });
      return;
    }

    receiveCommand(
      invokeHook(() => hooks.handle(command, publish)).pipe(
        Effect.catch(({ cause }) =>
          Effect.sync(() => {
            publish({
              kind: 'failure',
              code: errorCode(cause),
              recoverable: true,
              ...('sessionId' in command ? { sessionId: command.sessionId } : {}),
              ...('captureId' in command ? { captureId: command.captureId } : {}),
              ...('turnId' in command ? { turnId: command.turnId } : {}),
              ...('revision' in command ? { revision: command.revision } : {}),
            });
          }),
        ),
      ),
      { signal: lifetime.signal },
    );
  };

  port.on('message', onMessage);
  return { dispose };
}

export interface StartVoiceWorkerThreadOptions {
  readonly port: VoiceWorkerMessagePort;
  readonly environment?: Record<string, string | undefined>;
  readonly mediaPort?: VoiceWorkerMediaPort;
  readonly spoolFiles: TurnSpoolFiles;
  readonly spawnExtendedProcess?: HostExtendedProcessSpawner;
  readonly platform?: string;
  readonly whisperRuntime?: WhisperRuntime;
  readonly sileroRuntime?: SileroRuntime;
  readonly moduleLoader?: PoModuleLoaderService;
  readonly path?: SileroPath;
  readonly fileURLToPath?: (url: string | URL) => string;
  readonly onDisposeError?: (error: unknown) => void;
  readonly minimumLogLevel?: VoiceLogLevel;
  readonly logger?: VoiceLogger;
}

export function startVoiceWorkerThread(options: StartVoiceWorkerThreadOptions): VoiceWorkerRuntimeHandle {
  const transport = new AbortController();
  const fileURLToPath =
    options.fileURLToPath ??
    (options.spoolFiles.fileURLToPath ? (url: string | URL) => options.spoolFiles.fileURLToPath!(url) : undefined);
  const sileroRuntime =
    options.sileroRuntime ??
    (options.moduleLoader && options.path && fileURLToPath
      ? {
          existsSync: (filePath: string) => options.spoolFiles.exists(filePath),
          fileURLToPath,
          path: options.path,
          moduleLoader: options.moduleLoader,
        }
      : undefined);
  const minimumLogLevel = options.minimumLogLevel ?? parseVoiceLogLevel(options.environment?.PO_LOG_LEVEL);
  const logger = options.logger ?? (minimumLogLevel ? createConsoleVoiceLogger(minimumLogLevel) : undefined);
  const runtime = startVoiceWorker(
    options.port,
    new VoiceWorkerPipeline({
      environment: options.environment ?? {},
      spoolFiles: options.spoolFiles,
      ...(options.spawnExtendedProcess ? { spawnExtendedProcess: options.spawnExtendedProcess } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      whisperRuntime: options.whisperRuntime ?? whisperRuntimeFromSpool(options.spoolFiles),
      ...(sileroRuntime ? { sileroRuntime } : {}),
      ...(options.mediaPort ? { clientMedia: connectVoiceWorkerMedia(options.mediaPort, transport.signal) } : {}),
      ...(logger ? { logger } : {}),
    }),
  );
  options.port.once?.('close', () => {
    transport.abort();
    void runtime.dispose().catch((error) => {
      options.onDisposeError?.(error);
    });
  });
  return runtime;
}
