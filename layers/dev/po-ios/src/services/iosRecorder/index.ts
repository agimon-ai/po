import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { Cause, Effect, Option } from 'effect';

import { RECORDING_EARLY_EXIT_MS, RECORDING_FINALIZE_MS } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import type { FinishedRecording, IosRecorder, IosRecorderOptions, RecorderProcess } from './type';

interface Recording {
  readonly filePath: string;
  readonly startedAt: number;
  readonly process: RecorderProcess;
  readonly deadline: AbortController;
  scheduled?: Promise<unknown>;
  done?: Promise<FinishedRecording>;
}

/** The helper and devicectl lead with `ERROR: <reason>` then detail lines; simctl ends with its reason. */
const reasonLine = (text: string) => {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return (
    lines
      .find((line) => line.startsWith('ERROR:'))
      ?.slice('ERROR:'.length)
      .trim() ??
    lines.at(-1) ??
    ''
  );
};

/** The helper's USB `record-screen` on phones, as QuickTime does, and `simctl io recordVideo` on simulators. */
export function createIosRecorder(options: IosRecorderOptions): IosRecorder {
  const now = options.now ?? Date.now;
  const earlyExitMs = options.earlyExitMs ?? RECORDING_EARLY_EXIT_MS;
  const finalizeMs = options.finalizeMs ?? RECORDING_FINALIZE_MS;
  const recordings = new Map<string, Recording>();

  let disposing: Promise<void> | undefined;

  const warn = (message: string, error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    return options.invocation.runExit(Effect.logWarning(`${message}: ${detail}`)).catch(() => undefined);
  };

  /** Interrupts once and waits for the file; later callers share the same outcome. */
  const finish = (recording: Recording) => {
    recording.done ??= (async () => {
      recording.deadline.abort();
      const endedAt = now();
      recording.process.interrupt();
      // SIGINT grace must still work during plugin teardown, after the host stops admitting effects.
      const outcome = Option.getOrUndefined(
        await runAtBoundary(
          Effect.timeoutOption(
            Effect.tryPromise({
              try: () => recording.process.exited,
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            finalizeMs,
          ),
        ),
      );
      if (outcome === undefined) {
        recording.process.kill();
        await recording.process.exited;
        throw new IosError({
          code: 'IOS_COMMAND_FAILED',
          reason: `The recording did not finalize within ${String(finalizeMs)}ms.`,
        });
      }
      const failure = outcome.code === 0 || outcome.code === null ? '' : reasonLine(outcome.stderr);
      return {
        filePath: recording.filePath,
        durationMs: endedAt - recording.startedAt,
        ...(failure ? { failure } : {}),
      };
    })();
    return recording.done;
  };

  const drain = async (recording: Recording) => {
    try {
      return await finish(recording);
    } finally {
      await recording.scheduled;
    }
  };
  return {
    async start({ udid, kind, filePath, maxSeconds }) {
      // Phones record through macOS USB screen capture: devicectl screen-record is unsupported on the phones tried.
      const argv =
        kind === 'device'
          ? [
              await options.helperBinary(),
              'record-screen',
              await options.deviceName(udid),
              filePath,
              String(maxSeconds),
            ]
          : ['xcrun', 'simctl', '--set', options.deviceSet, 'io', udid, 'recordVideo', '--codec=h264', filePath];
      if (disposing) throw new IosError({ code: 'IOS_COMMAND_FAILED', reason: 'The recorder is shut down.' });
      if (recordings.has(udid)) {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: 'This device is already recording; call ios.stopRecording first.',
        });
      }
      // ponytail: a recorder orphaned by a Po crash runs until maxSeconds on a phone, and until simctl dies on a simulator.
      const child = options.spawn(argv);
      const recording: Recording = { filePath, startedAt: now(), process: child, deadline: new AbortController() };
      recordings.set(udid, recording);
      const outcome = await invokeIos(
        options.invocation,
        Effect.timeoutOption(
          Effect.promise(() => child.exited),
          earlyExitMs,
        ),
      ).catch(async (error: unknown) => {
        await finish(recording).catch((finalizeError: unknown) =>
          warn('Failed to finalize iOS recording after start failed', finalizeError),
        );
        if (recordings.get(udid) === recording) recordings.delete(udid);
        throw error;
      });
      const early = Option.getOrUndefined(outcome);
      if (early !== undefined) {
        if (recordings.get(udid) === recording) recordings.delete(udid);
        throw new IosError({
          code: 'IOS_COMMAND_FAILED',
          reason: `Recording did not start (exit ${String(early.code)}): ${reasonLine(early.stderr) || 'no output'}`,
        });
      }
      // The finished file waits here until the next stop claims it.
      if (recording.done) return;
      // The host may retire before the deadline. Either exit must start finalization exactly once.
      recording.scheduled = options.invocation
        .runExit(Effect.sleep(maxSeconds * 1000), { signal: recording.deadline.signal })
        .then(() => finish(recording))
        .catch((finalizeError: unknown) => warn('Failed to finalize iOS recording on auto-stop', finalizeError));
    },
    async stop(udid) {
      const recording = recordings.get(udid);
      if (recording === undefined) return undefined;
      try {
        return await drain(recording);
      } finally {
        if (recordings.get(udid) === recording) recordings.delete(udid);
      }
    },
    dispose() {
      disposing ??= Promise.allSettled([...recordings.values()].map(drain)).then(() => recordings.clear());
      return disposing;
    },
  };
}
