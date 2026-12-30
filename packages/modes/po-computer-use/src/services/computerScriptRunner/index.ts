import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type FileSystem,
  type PoIpcWorkerService,
} from '@agimon-ai/po-core/platform';
import type { PoModuleLoaderService } from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, type Path, Queue, Result } from 'effect';

import { ComputerRefusal } from '../../dataTypes/computerBoundaryFailure';
import { ComputerScriptExecutionError } from '../../dataTypes/computerScriptExecutionError';
import { computerBoundaryFailure } from '../../models/computerBoundaryFailure';
import type {
  ComputerScriptExecutionOptions,
  ComputerScriptExecutionResult,
  ComputerScriptRunnerOptions,
} from '../../types/computerScript';
import type {
  ComputerUseAction,
  ComputerUseObservationOptions,
  ComputerUseSessionClient,
} from '../../types/computerUse';
import { computerError, computerIo, runComputer, type ComputerInvocation } from '../computerEffects';
import { COMPUTER_SCRIPT_WORKER_SOURCE } from '../computerScriptWorker';
import { observationOptions } from '../computerUseApi';
const DEFAULT_TIMEOUT_MS = 30_000;
// safety-cap: hard 256 KB ceiling on script worker stdout/result IPC payload
const DEFAULT_SAFETY_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_PENDING_OPERATIONS = 64;

interface WorkerMessage {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly operation?: unknown;
  readonly payload?: unknown;
  readonly level?: unknown;
  readonly message?: unknown;
  readonly resultJson?: unknown;
  readonly error?: unknown;
}

export interface ComputerScriptRunnerHost {
  readonly path: Path.Path;
  readonly invocation?: ComputerInvocation;
  readonly workers?: PoIpcWorkerService;
  readonly fs?: FileSystem;
  readonly moduleLoader?: Pick<PoModuleLoaderService, 'resolve'>;
}

export class SessionScriptRunner {
  private readonly client: ComputerUseSessionClient;
  private readonly allowedScriptPaths: readonly string[];
  private readonly scriptRoot?: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(
    options: ComputerScriptRunnerOptions,
    private readonly environment: Readonly<Record<string, string | undefined>>,
    private readonly host?: ComputerScriptRunnerHost,
  ) {
    this.client = options.client;
    this.allowedScriptPaths = options.allowedScriptPaths;
    this.scriptRoot = options.scriptRoot;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SAFETY_MAX_OUTPUT_BYTES;
  }

  async execute(
    scriptPath: string,
    input: unknown,
    signal?: AbortSignal,
    options: ComputerScriptExecutionOptions = {},
    cwd?: string,
  ): Promise<ComputerScriptExecutionResult> {
    signal?.throwIfAborted();
    const { scriptRoot, environment, client, allowedScriptPaths, maxOutputBytes, timeoutMs } = this;
    const host = this.host;
    if (!host?.path || !host.workers || !host.fs) throw new Error('Computer script execution requires a desktop host.');
    const { path, workers, fs } = host;
    const canonical = (file: string) =>
      computerIo((abort) => fs.canonicalPath(file, withAbortSignal(abort, BACKGROUND_CONTEXT))).pipe(
        Effect.flatMap((result) => (result.ok ? Effect.succeed(result.value) : Effect.fail(result.error))),
      );
    let running = false,
      completedActions = 0,
      actionInFlight = false;
    const program = Effect.gen(function* () {
      const base = scriptRoot ?? cwd ?? environment.PI_PROJECT_ROOT;
      if (base !== undefined && !path.isAbsolute(base))
        throw new ComputerRefusal({ message: 'Computer script root must be absolute.' });
      if (!base && !path.isAbsolute(scriptPath))
        throw new ComputerRefusal({ message: 'Relative computer scripts require a project root.' });
      const resolvedPath = yield* canonical(base ? path.resolve(base, scriptPath) : scriptPath);
      const trusted = options.trusted === true;
      if (trusted || scriptRoot === undefined) {
        const allowed = yield* Effect.forEach(
          allowedScriptPaths,
          (candidate) =>
            !path.isAbsolute(candidate) && !base
              ? Effect.succeed('')
              : canonical(base ? path.resolve(base, candidate) : candidate).pipe(
                  Effect.catch(() => Effect.succeed('')),
                ),
          { concurrency: 4 },
        );
        if (!allowed.includes(resolvedPath))
          throw new ComputerRefusal({ message: 'Computer script path is not explicitly allowed.' });
      }
      if (!/\.(ts|js|mjs)$/u.test(resolvedPath))
        throw new ComputerRefusal({ message: 'Computer scripts must be JavaScript or erasable TypeScript files.' });
      const root = yield* canonical(scriptRoot ?? path.dirname(resolvedPath));
      const relative = path.relative(root, resolvedPath);
      if (!trusted && (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
        throw new ComputerRefusal({ message: 'Computer script escapes the admitted script root.' });
      }
      const serializedInput = JSON.stringify(input);
      if (serializedInput === undefined)
        throw new ComputerRefusal({ message: 'Computer script input must be JSON serializable.' });
      if (new TextEncoder().encode(serializedInput).byteLength > maxOutputBytes)
        throw new ComputerRefusal({ message: 'Computer script input exceeds the size limit.' });
      let quickjsPath: string | undefined;
      if (!trusted) {
        if (!host.moduleLoader)
          throw new ComputerRefusal({ message: 'Computer script execution requires a desktop host.' });
        quickjsPath = host.moduleLoader.resolve('quickjs-emscripten', new URL(import.meta.url));
      }
      const moduleUrl = (yield* path.toFileUrl(quickjsPath ?? resolvedPath)).href;
      signal?.throwIfAborted();
      const started = performance.now();

      const logs: string[] = [];
      let outputBytes = 0;

      let observations = 0;

      running = true;
      let settled = false,
        completing = false,
        outstanding = 0;
      const failure = yield* Deferred.make<never, Error>();
      const messages = yield* Queue.bounded<WorkerMessage>(MAX_PENDING_OPERATIONS + 1);
      const finish = (error: Error) => {
        settled = true;
        Deferred.doneUnsafe(failure, Effect.fail(error));
      };
      const addOutput = (value: string): boolean => {
        outputBytes += new TextEncoder().encode(value).byteLength;
        if (outputBytes <= maxOutputBytes) return true;
        finish(new ComputerRefusal({ message: 'Computer script output exceeded the size limit.' }));
        return false;
      };
      const observe = Effect.fnUntraced(function* (options: ComputerUseObservationOptions) {
        const includeScreenshot = options.includeScreenshot === true;
        const value = yield* computerIo((abort) =>
          client.observe(abort, {
            ...options,
            includeScreenshot,
          }),
        );
        observations += 1;
        const { screenshot, ...semantic } = value;
        if (new TextEncoder().encode(JSON.stringify(semantic)).byteLength > maxOutputBytes)
          return yield* Effect.fail(new ComputerRefusal({ message: 'Computer observation exceeds the size limit.' }));
        if (includeScreenshot && screenshot) {
          if (
            (screenshot.mimeType !== 'image/png' && screenshot.mimeType !== 'image/jpeg') ||
            screenshot.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
          ) {
            return yield* Effect.fail(new ComputerRefusal({ message: 'Computer screenshot exceeds the image limit.' }));
          }
          return { ...semantic, screenshot };
        }
        return semantic;
      });

      const onMessage = (message: unknown) => {
        if (settled) return;
        const raw = message as WorkerMessage;
        if (
          !raw ||
          typeof raw !== 'object' ||
          new TextEncoder().encode(JSON.stringify(raw)).byteLength > maxOutputBytes + 4096
        ) {
          finish(new ComputerRefusal({ message: 'Computer worker message exceeds the size limit.' }));
          return;
        }
        if (raw.type === 'log' && typeof raw.message === 'string') {
          const line = `[${String(raw.level)}] ${raw.message}`;
          if (addOutput(line)) logs.push(line);
          return;
        }
        if (raw.type === 'program') {
          if (
            completing ||
            typeof raw.id !== 'string' ||
            raw.id.length > 128 ||
            (raw.operation !== 'observe' && raw.operation !== 'act') ||
            outstanding >= MAX_PENDING_OPERATIONS
          ) {
            finish(new ComputerRefusal({ message: 'Invalid or excessive computer program operations.' }));
            return;
          }
          outstanding += 1;
        } else if (raw.type === 'failed' && typeof raw.error === 'string') {
          finish(new ComputerRefusal({ message: raw.error }));
          return;
        } else if (raw.type === 'complete') {
          if (completing) {
            finish(new ComputerRefusal({ message: 'Computer worker completed twice.' }));
            return;
          }
          completing = true;
        } else return;
        if (!Queue.offerUnsafe(messages, raw))
          finish(new ComputerRefusal({ message: 'Invalid or excessive computer program operations.' }));
      };
      const work = Effect.gen(function* () {
        const worker = yield* workers.start({
          source: COMPUTER_SCRIPT_WORKER_SOURCE,
          cwd: base ?? root,
          environment: trusted ? environment : {},
          onMessage,
          onOutput: (bytes) => {
            if (!settled) addOutput(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
          },
          onError: finish,
          onClose: (code, exitSignal) => {
            if (!settled)
              finish(
                new ComputerRefusal({
                  message:
                    'Computer script worker exited before completion (' + (exitSignal ?? code ?? 'unknown') + ').',
                }),
              );
          },
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            settled = true;
          }),
        );
        yield* worker.send({
          type: 'start',
          scriptPath: resolvedPath,
          scriptRoot: root,
          input: JSON.parse(serializedInput) as unknown,
          trusted,
          quickjsPath,
          moduleUrl,
          timeoutMs: timeoutMs,
          maxOutputBytes: maxOutputBytes,
        });
        while (true) {
          const raw = yield* Queue.take(messages);
          if (settled) return yield* Deferred.await(failure);
          if (raw.type === 'complete') {
            const resultJson = raw.resultJson;
            if (resultJson !== undefined && typeof resultJson !== 'string')
              throw new ComputerRefusal({ message: 'Computer script returned an invalid result.' });
            if (typeof resultJson === 'string' && !addOutput(resultJson)) return yield* Deferred.await(failure);
            const observation = yield* observe({
              includeScreenshot: options.includeScreenshot === true,
            });
            if (settled || !addOutput(JSON.stringify({ ...observation, screenshot: undefined })))
              return yield* Deferred.await(failure);
            return {
              ...(typeof resultJson === 'string' ? { result: JSON.parse(resultJson) as unknown } : {}),
              observation,
              logs,
              metrics: {
                actions: completedActions,
                observations,
                durationMs: Math.round(performance.now() - started),
                outputBytes,
              },
            };
          }
          if (raw.operation === 'observe') {
            const result = yield* Effect.result(
              Effect.try({ try: () => observationOptions(raw.payload), catch: computerBoundaryFailure }).pipe(
                Effect.flatMap(observe),
              ),
            );
            yield* worker.send({
              type: 'response',
              id: raw.id,
              ...(Result.isFailure(result) ? { error: result.failure.message } : { value: result.success }),
            });
          } else {
            // Failed dispatch is uncertain: exit without consuming any later action.
            actionInFlight = true;
            const value = yield* computerIo((abort) => client.act(raw.payload as ComputerUseAction, abort));
            completedActions++;
            actionInFlight = false;
            yield* worker.send({ type: 'response', id: raw.id, value });
          }
          outstanding--;
        }
      });
      return yield* Effect.raceFirst(work, Deferred.await(failure)).pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new ComputerRefusal({ message: 'Computer script execution timed out.' })),
        }),
      );
    });
    try {
      return await runComputer(host?.invocation, Effect.scoped(program), signal);
    } catch (error) {
      if (!running) throw error;
      throw new ComputerScriptExecutionError({
        message: signal?.aborted ? 'Computer script execution was cancelled.' : computerError(error).message,
        completedActions,
        outcomeUncertain: actionInFlight,
      });
    }
  }
}

export class ComputerScriptRunner extends SessionScriptRunner {
  constructor(options: ComputerScriptRunnerOptions, host?: ComputerScriptRunnerHost) {
    super(options, {}, host);
  }
}
