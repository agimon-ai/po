import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainThread, MessageChannel, type MessagePort, parentPort, Worker, workerData } from 'node:worker_threads';

import type {
  PoModuleLoaderService,
  PoPrivateSpoolFiles,
  PoShellTitleCommand,
  PoSkillLoadOptions,
  PoSkillLoadWorkerResult,
  PoVoiceWorkerHandle,
  PoWorkerThreadsService,
} from '@agimon-ai/po-contract';
import { resolvePoLogLevel, toEffectLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';
import { Context, Deferred, Effect, Exit, References, type Path } from 'effect';

import { ForwardedError, WorkerThreadStartError } from '../../dataTypes/hostErrors';

const runPreservingError = <A>(
  effect: Effect.Effect<A, ForwardedError>,
  minimumLogLevel: PoLogLevel = 'info',
): Promise<A> =>
  Effect.runPromiseWith(Context.make(References.MinimumLogLevel, toEffectLogLevel(minimumLogLevel)))(effect).catch(
    (error: unknown) => {
      throw error instanceof ForwardedError ? error.cause : error;
    },
  );
import { type AdmitModule, localModule, nodeModuleLoader } from '../nodeModuleLoader';
import { nodePath } from '../nodePlatform/sync';
import { nodePrivateSpoolFiles } from '../privateSpoolFiles';
import { nodeSpawnExtendedProcess } from '../rawProcess';

const SKILL_LOADER_MARKER = '__poSkillLoader';
const SHELL_TITLE_MARKER = '__poShellTitle';
const VOICE_WORKER_MARKER = '__poVoiceWorker';
const SPREADSHEET_WORKER_MARKER = '__poSpreadsheetWorker';

interface SkillLoaderWorkerData {
  readonly [SKILL_LOADER_MARKER]: true;
  readonly moduleUrl: string;
  readonly loadOptions: PoSkillLoadOptions;
  readonly minimumLogLevel?: PoLogLevel;
}

interface ShellTitleWorkerData {
  readonly [SHELL_TITLE_MARKER]: true;
  readonly frames: readonly string[];
  readonly intervalMs: number;
  readonly minimumLogLevel?: PoLogLevel;
}

interface VoiceWorkerData {
  readonly [VOICE_WORKER_MARKER]: true;
  readonly moduleUrl: string;
  readonly environment: Record<string, string | undefined>;
  readonly mediaPort?: MessagePort;
  readonly minimumLogLevel?: PoLogLevel;
}

interface SpreadsheetWorkerData {
  readonly [SPREADSHEET_WORKER_MARKER]: true;
  readonly glue: string;
  readonly minimumLogLevel?: PoLogLevel;
}
function isSkillLoaderWorkerData(value: unknown): value is SkillLoaderWorkerData {
  return (
    typeof value === 'object' && value !== null && SKILL_LOADER_MARKER in value && value[SKILL_LOADER_MARKER] === true
  );
}

function isShellTitleWorkerData(value: unknown): value is ShellTitleWorkerData {
  return (
    typeof value === 'object' && value !== null && SHELL_TITLE_MARKER in value && value[SHELL_TITLE_MARKER] === true
  );
}

function isVoiceWorkerData(value: unknown): value is VoiceWorkerData {
  return (
    typeof value === 'object' && value !== null && VOICE_WORKER_MARKER in value && value[VOICE_WORKER_MARKER] === true
  );
}

function isSpreadsheetWorkerData(value: unknown): value is SpreadsheetWorkerData {
  return (
    typeof value === 'object' &&
    value !== null &&
    SPREADSHEET_WORKER_MARKER in value &&
    value[SPREADSHEET_WORKER_MARKER] === true
  );
}
function selfWorkerUrl(): URL {
  const current = new URL(import.meta.url);
  return current.pathname.endsWith('.ts')
    ? new URL('../../../dist/src/services/nodeWorkerThreads/index.mjs', current)
    : current;
}

function runShellTitleWorker(port: NonNullable<typeof parentPort>, data: ShellTitleWorkerData): void {
  const output = createWriteStream('', { fd: 1, autoClose: false });
  let frameIndex = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const writeTitle = (title: string): void => {
    output.write(`\u001b]0;${title}\u0007`);
  };
  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
    frameIndex = 0;
  };
  port.on('message', (command: PoShellTitleCommand) => {
    stop();
    if (command.action === 'start') {
      const render = (): void => {
        writeTitle(`${data.frames[frameIndex % data.frames.length]} ${command.title}`);
        frameIndex += 1;
      };
      render();
      timer = setInterval(render, data.intervalMs);
      return;
    }
    writeTitle(command.title);
    if (command.action === 'dispose') {
      output.end(() => port.close());
    }
  });
}
if (!isMainThread && parentPort && isSkillLoaderWorkerData(workerData)) {
  const port = parentPort;
  const data = workerData;
  void (async () => {
    try {
      const loaded = (await import(data.moduleUrl)) as {
        loadSkills?: (options: PoSkillLoadOptions) => PoSkillLoadWorkerResult['result'];
      };
      if (typeof loaded.loadSkills !== 'function') {
        throw new Error('Skill loader module does not export loadSkills');
      }
      const result = loaded.loadSkills(data.loadOptions);
      port.postMessage({ ok: true, result } satisfies PoSkillLoadWorkerResult);
    } catch (error) {
      port.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies PoSkillLoadWorkerResult);
    }
  })();
}
if (!isMainThread && parentPort && isShellTitleWorkerData(workerData)) {
  runShellTitleWorker(parentPort, workerData);
}
if (!isMainThread && parentPort && isVoiceWorkerData(workerData)) {
  const port = parentPort;
  const data = workerData;
  void (async () => {
    const loaded = (await import(data.moduleUrl)) as {
      startVoiceWorkerThread?: (options: {
        readonly port: typeof port;
        readonly environment: Record<string, string | undefined>;
        readonly mediaPort?: MessagePort;
        readonly spoolFiles: PoPrivateSpoolFiles;
        readonly spawnExtendedProcess?: typeof nodeSpawnExtendedProcess;
        readonly platform?: string;
        readonly moduleLoader?: PoModuleLoaderService;
        readonly path?: Path.Path;
        readonly fileURLToPath?: (url: string | URL) => string;
        readonly onDisposeError?: (error: unknown) => void;
        readonly minimumLogLevel?: PoLogLevel;
      }) => unknown;
    };
    if (typeof loaded.startVoiceWorkerThread !== 'function') {
      throw new Error('Voice worker module does not export startVoiceWorkerThread');
    }
    loaded.startVoiceWorkerThread({
      port,
      environment: data.environment,
      ...(data.mediaPort ? { mediaPort: data.mediaPort } : {}),
      spoolFiles: nodePrivateSpoolFiles,
      spawnExtendedProcess: nodeSpawnExtendedProcess,
      platform: process.platform,
      moduleLoader: nodeModuleLoader(),
      path: nodePath(),
      fileURLToPath,
      ...(data.minimumLogLevel === undefined ? {} : { minimumLogLevel: data.minimumLogLevel }),
      onDisposeError: () => {
        process.exitCode = 1;
      },
    });
  })();
}

function runSpreadsheetWorker(port: NonNullable<typeof parentPort>, data: SpreadsheetWorkerData): void {
  const readyDeferred = Deferred.makeUnsafe<Uint8Array>();
  const ready = runPreservingError(
    Deferred.await(readyDeferred).pipe(
      Effect.flatMap((binary) =>
        Effect.tryPromise({
          try: async () => {
            const wasm = (await import(data.glue)) as {
              default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
              Workbook: new (bytes: Uint8Array) => Record<string, (...args: unknown[]) => unknown> & { free(): void };
            };
            await wasm.default({ module_or_path: binary });
            return wasm;
          },
          catch: (cause) => new ForwardedError({ cause }),
        }),
      ),
    ),
    data.minimumLogLevel ?? 'info',
  );
  const books = new Map<number, Record<string, (...args: unknown[]) => unknown> & { free(): void }>();
  let next = 1;
  port.on(
    'message',
    async ({
      id,
      op,
      handle,
      method,
      args,
      bytes,
    }: {
      id?: number;
      op?: string;
      handle?: number;
      method?: string;
      args?: unknown[];
      bytes?: Uint8Array;
    }) => {
      if (op === 'init') {
        Deferred.doneUnsafe(readyDeferred, Exit.succeed(bytes!));
        return;
      }
      try {
        const wasm = await ready;
        if (op === 'free') {
          if (handle !== undefined) {
            books.get(handle)?.free();
            books.delete(handle);
          }
          return;
        }
        let value: unknown;
        if (op === 'open') {
          value = next++;
          books.set(value as number, new wasm.Workbook(bytes!));
        } else {
          const book = handle === undefined ? undefined : books.get(handle);
          if (book === undefined) throw new Error('The workbook is no longer open.');
          value = book[method!]!(...(args ?? []));
        }
        port.postMessage({ id, ok: true, value });
      } catch (error) {
        port.postMessage({
          id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          fatal: error instanceof Error && error.name === 'RuntimeError',
        });
      }
    },
  );
}

if (!isMainThread && parentPort && isSpreadsheetWorkerData(workerData)) {
  runSpreadsheetWorker(parentPort, workerData);
}
export function nodeWorkerThreads(
  admit?: AdmitModule,
  serviceOptions?: { readonly minimumLogLevel?: PoLogLevel },
): PoWorkerThreadsService {
  const minimumLogLevel: PoLogLevel = serviceOptions?.minimumLogLevel ?? 'info';
  return {
    start(options) {
      return Effect.acquireRelease(
        Effect.try({
          try: () => {
            const rawWorkerData = options.workerData;
            const workerData =
              typeof rawWorkerData === 'object' &&
              rawWorkerData !== null &&
              !Array.isArray(rawWorkerData) &&
              !(rawWorkerData instanceof Uint8Array) &&
              !('minimumLogLevel' in rawWorkerData)
                ? { ...(rawWorkerData as Record<string, unknown>), minimumLogLevel }
                : rawWorkerData;
            const worker = new Worker(localModule(options.module, admit), {
              workerData,
              env: {},
              execArgv: [],
              argv: [],
            });
            worker.on('message', options.onMessage);
            worker.on('error', options.onError);
            worker.once('exit', options.onExit);
            return worker;
          },
          catch: (cause) => new WorkerThreadStartError({ cause }),
        }),
        (worker) => Effect.promise(() => worker.terminate()),
      );
    },
    loadSkills(options) {
      const { signal } = options;
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted')),
        );
      }
      let module: URL;
      try {
        module = localModule(new URL(options.moduleUrl), admit);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return runPreservingError(
        Effect.callback<PoSkillLoadWorkerResult, ForwardedError>((resume) => {
          let settled = false;
          let worker: Worker | undefined;
          const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
            if (!worker) return;
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
          };
          const settleResolve = (value: PoSkillLoadWorkerResult) => {
            if (settled) return;
            settled = true;
            cleanup();
            void worker?.terminate();
            resume(Effect.succeed(value));
          };
          const settleReject = (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            void worker?.terminate();
            resume(
              Effect.fail(new ForwardedError({ cause: error instanceof Error ? error : new Error(String(error)) })),
            );
          };
          const onAbort = () => settleReject(signal?.reason ?? new Error('Aborted'));
          const onMessage = (message: PoSkillLoadWorkerResult) => settleResolve(message);
          const onError = (error: Error) => settleReject(error);
          const onExit = (code: number) => {
            if (code !== 0) settleReject(new Error(`Skill worker exited with code ${code}`));
            else settleReject(new Error('Skill worker exited without sending a result'));
          };
          try {
            worker = new Worker(selfWorkerUrl(), {
              workerData: {
                [SKILL_LOADER_MARKER]: true,
                moduleUrl: module.href,
                loadOptions: {
                  cwd: options.loadOptions.cwd,
                  agentDir: options.loadOptions.agentDir,
                  skillPaths: [...options.loadOptions.skillPaths],
                  includeDefaults: options.loadOptions.includeDefaults,
                },
                minimumLogLevel,
              } satisfies SkillLoaderWorkerData,
              env: {},
              execArgv: [],
              argv: [],
            });
          } catch (error) {
            resume(
              Effect.fail(new ForwardedError({ cause: error instanceof Error ? error : new Error(String(error)) })),
            );
            return;
          }
          worker.unref();
          signal?.addEventListener('abort', onAbort, { once: true });
          worker.once('message', onMessage);
          worker.once('error', onError);
          worker.once('exit', onExit);
          return Effect.sync(() => {
            if (settled) return;
            settled = true;
            cleanup();
            void worker?.terminate();
          });
        }),
      );
    },
    startShellTitle(options) {
      const worker = new Worker(selfWorkerUrl(), {
        workerData: {
          [SHELL_TITLE_MARKER]: true,
          frames: [...options.frames],
          intervalMs: options.intervalMs,
          minimumLogLevel,
        } satisfies ShellTitleWorkerData,
        env: {},
        execArgv: [],
        argv: [],
      });
      worker.once('error', options.onError);
      worker.once('exit', options.onExit);
      return {
        postMessage(command) {
          worker.postMessage(command);
        },
        unref() {
          worker.unref();
        },
      };
    },
    startVoiceWorker(options) {
      const module = localModule(new URL(options.moduleUrl), admit);
      const env = { ...options.environment };
      const voiceLogLevel = serviceOptions?.minimumLogLevel ?? resolvePoLogLevel({ env }).level;
      if (!options.withMediaChannel) {
        return new Worker(selfWorkerUrl(), {
          name: 'po-voice',
          env,
          workerData: {
            [VOICE_WORKER_MARKER]: true,
            moduleUrl: module.href,
            environment: env,
            minimumLogLevel: voiceLogLevel,
          } satisfies VoiceWorkerData,
        }) as unknown as PoVoiceWorkerHandle;
      }
      const { port1, port2 } = new MessageChannel();
      try {
        const worker = new Worker(selfWorkerUrl(), {
          name: 'po-voice',
          env,
          workerData: {
            [VOICE_WORKER_MARKER]: true,
            moduleUrl: module.href,
            environment: env,
            mediaPort: port2,
            minimumLogLevel: voiceLogLevel,
          } satisfies VoiceWorkerData,
          transferList: [port2],
        });
        return Object.assign(worker, { mediaPort: port1 }) as unknown as PoVoiceWorkerHandle;
      } catch (error) {
        port1.close();
        port2.close();
        throw error;
      }
    },
    startSpreadsheetWorker(options) {
      const glue = localModule(new URL(options.glue), admit);
      const worker = new Worker(selfWorkerUrl(), {
        workerData: {
          [SPREADSHEET_WORKER_MARKER]: true,
          glue: glue.href,
          minimumLogLevel,
        } satisfies SpreadsheetWorkerData,
        env: {},
        execArgv: [],
        argv: [],
      });
      worker.unref();
      worker.on('message', options.onMessage);
      worker.on('error', options.onError);
      worker.on('exit', options.onExit);
      return {
        postMessage(message) {
          worker.postMessage(message);
        },
        terminate() {
          return worker.terminate();
        },
      };
    },
  };
}
