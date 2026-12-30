import type {
  PoHeadlessCommand,
  PoHeadlessExecutionContext,
  PoHeadlessTool,
  PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { BASH_TOOL_LABEL, BASH_TOOL_NAME } from '../../constants/bashTool';
import { MS_PER_SECOND } from '../../constants/headless';
import { COMMAND_NAME, SERVER_COMMAND_DESCRIPTION } from '../../constants/runners';
import { type BashParams, BashParamsSchema } from '../../schemas/bashTool';
import { formatRunResult } from '../../services/bashResult';
import { stopRunnerProcess } from '../../services/reconcile';
import { getBackgroundThresholdMs } from '../../services/runnerConfig';
import type { RunnerDependencies } from '../../services/runnerDependencies/type';
import { parseRunnersCommand } from '../../services/runnersCommand';
import type { RunnerRecord } from '../../types/runnerRegistry';
import type { RunnerStartFailureCode } from '../../types/webRunners';
import { requireRunnerHostPlatform } from '../runnerPlatform';
import type { RunnerSequenceService } from '../runnerSequence';
import { isSequenceId } from '../runnerSequenceStore';

export function createHeadlessBashTool(
  runSequence: RunnerSequenceService['run'] | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): PoHeadlessTool<typeof BashParamsSchema> {
  return {
    name: BASH_TOOL_NAME,
    effect: 'write',
    label: BASH_TOOL_LABEL,
    description:
      'Execute an array of Bash commands in order in the current working directory, stopping on first failure. Each command gets a complete saved log; return all log paths and only the last executed result. Do not pipe or redirect output to a file, head, or tail. Runner saves full logs automatically and bounds returned output.',
    promptSnippet: 'Execute shell commands with bounded foreground output and supervised background runners',
    promptGuidelines: [
      `A command sequence still running after ${Math.round(getBackgroundThresholdMs(environment) / MS_PER_SECOND)} seconds remains active as a background runner with an id and streaming log paths.`,
      'Pass background: true for commands that should remain active, such as dev servers and watchers.',
      'For the bash tool, always pass command as an array, including for one command. interactive: true applies only to the last command.',
      'Do not pipe or redirect command output to a file, head, or tail. Full logs are saved automatically; returned output is already bounded.',
      'Stop background runners when they are no longer needed.',
    ],
    parameters: BashParamsSchema,
    executionMode: 'serial',
    execute: async (
      _toolCallId: string,
      params: BashParams,
      signal: AbortSignal | undefined,
      onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
      context: PoHeadlessExecutionContext,
    ) => {
      if (signal?.aborted) throw new Error('Operation aborted');
      if (!runSequence) throw new Error('This host does not support supervised Bash command sequences.');
      return runSequence(params, context, _toolCallId, signal, onUpdate);
    },
  };
}

export interface HeadlessRunnersCommandOptions {
  /** Checks a typed folder exists before a runner starts in it. */
  fs?: FileSystem | undefined;
  /** Hears every start: why it did not happen, or undefined when it did, so the runners panel can say. */
  onStart?: (sessionId: string, failure: string | undefined, code?: RunnerStartFailureCode) => void;
  /** Hears a Stop that did not take, so the run's Stop button can offer a retry. */
  onStopFailure?: (sessionId: string, runId: string, message: string) => void;
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  sequences?: Pick<RunnerSequenceService, 'get' | 'list' | 'stop'>;
  signal?: AbortSignal;
}

/** A folder as typed, relative to the session directory; undefined when it is not one. */
async function runnerFolder(
  resolve: Path.Path['resolve'],
  sessionDirectory: string,
  folder: string | undefined,
  fs: FileSystem | undefined,
): Promise<string | undefined> {
  if (folder === undefined) return sessionDirectory;
  const path = resolve(sessionDirectory, folder);
  if (!fs) return path;
  const info = await fs.fileInfo(path, BACKGROUND_CONTEXT);
  return info.ok && info.value.kind === 'directory' ? path : undefined;
}

export function createBoundHeadlessRunnersCommand(
  resolve: Path.Path['resolve'],
  dependencies: RunnerDependencies,
  { fs, onStart, onStopFailure, sequences, signal, translate }: HeadlessRunnersCommandOptions = {},
): PoHeadlessCommand {
  const t =
    translate ??
    ((_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      formatMessage(fallback, vars));
  /** Stops one registered run and records it; a Stop that did not take reaches its Stop button. */
  async function stopRecord(record: RunnerRecord, sessionId: string, reason: string | undefined): Promise<boolean> {
    const stopped = await stopRunnerProcess(
      record,
      dependencies.launcher,
      dependencies.rmuxBackend,
      {
        registry: dependencies.runnerRegistry,
        intent: {
          reason: 'stopped',
          terminationReason: 'user_stop',
          ...(reason ? { stopReason: reason } : {}),
        },
      },
      dependencies.processControl,
    );
    if (stopped)
      await dependencies.runnerRegistry.complete(
        record.id,
        { reason: 'stopped', code: null, signal: null, ...(reason ? { stopReason: reason } : {}) },
        sessionId,
      );
    else
      onStopFailure?.(
        sessionId,
        record.id,
        t('runner.notice.stopFailed', 'Could not stop runner {id}.', { id: record.id }),
      );
    return stopped;
  }
  return {
    name: COMMAND_NAME,
    description: SERVER_COMMAND_DESCRIPTION,
    async execute(args: string, context: PoHeadlessExecutionContext) {
      signal?.throwIfAborted();
      const request = parseRunnersCommand(args);
      if (request.kind === 'space') {
        const active = await dependencies.runnerRegistry.listBySession(context.sessionId);
        await context.client.notify({
          body:
            active.length === 1
              ? t('runner.notice.activeOne', '{count} active runner.', { count: active.length })
              : t('runner.notice.activeMany', '{count} active runners.', { count: active.length }),
          localization: {
            body:
              active.length === 1
                ? {
                    key: 'runner.notice.activeOne',
                    fallback: '{count} active runner.',
                    vars: { count: String(active.length) },
                  }
                : {
                    key: 'runner.notice.activeMany',
                    fallback: '{count} active runners.',
                    vars: { count: String(active.length) },
                  },
          },
          level: 'info',
        });
        return;
      }
      if (request.kind === 'start') {
        if (!request.command) throw new Error('Usage: /runners start [name=x] [cwd=y] [interactive=true] -- <command>');
        const cwd = await runnerFolder(resolve, context.cwd, request.cwd, fs);
        if (cwd === undefined) {
          const message = t('runner.notice.folderMissing', 'That folder does not exist: {folder}', {
            folder: request.cwd ?? '',
          });
          onStart?.(context.sessionId, message, 'folder_missing');
          await context.client.notify({
            body: message,
            level: 'error',
            localization: {
              body: {
                key: 'runner.notice.folderMissing',
                fallback: 'That folder does not exist: {folder}',
                vars: { folder: request.cwd ?? '' },
              },
            },
          });
          return;
        }
        const result = await dependencies.bashRunService.run({
          command: request.command,
          background: true,
          ...(signal ? { signal } : {}),
          sessionId: context.sessionId,
          cwd,
          ...(request.name ? { name: request.name } : {}),
          ...(request.interactive ? { interactive: true } : {}),
          ...(request.preferInteractive ? { preferInteractive: true } : {}),
        });
        if (result.kind === 'failed') onStart?.(context.sessionId, result.error, 'start_failed');
        else onStart?.(context.sessionId, undefined);
        await context.client.notify({
          body:
            (await formatRunResult(result, {}, undefined, dependencies.settings, dependencies.environment)).content[0]
              ?.text ?? 'Runner started.',
          level: result.kind === 'failed' ? 'error' : 'info',
        });
        return;
      }
      if (request.kind === 'stopAll') {
        // Cancel sequences first, so stopping a stage cannot advance to the next command.
        const activeSequences = (await sequences?.list()) ?? [];
        const cancellations = await Promise.allSettled(
          activeSequences.map(async (item) => {
            if (item.sessionId !== context.sessionId) throw new Error('Sequence belongs to another session.');
            return sequences!.stop(item.id, request.reason);
          }),
        );
        const records = await dependencies.runnerRegistry.listBySession(context.sessionId);
        const results = await Promise.all(
          records.map((record) => stopRecord(record, context.sessionId, request.reason)),
        );
        const stopped = results.filter(Boolean).length;
        const failed = results.length - stopped;
        const vars = { count: String(stopped), failed: String(failed) };
        const copy = failed
          ? { key: 'runner.notice.stopAllFailed', fallback: 'Stopped {count} runners; {failed} did not stop.' }
          : { key: 'runner.notice.stoppedAll', fallback: 'Stopped {count} runners.' };
        await context.client.notify({
          body: t(copy.key, copy.fallback, vars),
          localization: { body: { ...copy, vars } },
          level: failed ? 'error' : 'info',
        });
        if (cancellations.length)
          await context.client.notify({
            body: cancellations.some((result) => result.status === 'rejected')
              ? 'Some sequences could not be cancelled.'
              : 'Stop requested for all active sequences.',
            level: cancellations.some((result) => result.status === 'rejected') ? 'error' : 'info',
          });
        return;
      }
      if (!request.id) throw new Error('Usage: /runners stop <runner-id> [reason]');
      if (isSequenceId(request.id)) {
        if (!sequences) throw new Error('Sequence controls are unavailable.');
        await sequences.stop(request.id, request.reason);
        await context.client.notify({
          body: t('runner.notice.sequenceStop', 'Stop requested for sequence {id}.', { id: request.id }),
          level: 'info',
          localization: {
            body: {
              key: 'runner.notice.sequenceStop',
              fallback: 'Stop requested for sequence {id}.',
              vars: { id: request.id },
            },
          },
        });
        return;
      }
      const record = await dependencies.runnerRegistry.get(request.id, context.sessionId);
      if (!record) {
        await context.client.notify({
          body: t('runner.notice.notActive', 'No active runner {id} in this session.', { id: request.id }),
          level: 'warning',
          localization: {
            body: {
              key: 'runner.notice.notActive',
              fallback: 'No active runner {id} in this session.',
              vars: { id: request.id },
            },
          },
        });
        return;
      }
      const stopped = await stopRecord(record, context.sessionId, request.reason);
      await context.client.notify({
        body: stopped
          ? t('runner.notice.stopped', 'Stopped runner {id}.', { id: request.id })
          : t('runner.notice.stopFailed', 'Could not stop runner {id}.', { id: request.id }),
        localization: {
          body: stopped
            ? { key: 'runner.notice.stopped', fallback: 'Stopped runner {id}.', vars: { id: request.id } }
            : { key: 'runner.notice.stopFailed', fallback: 'Could not stop runner {id}.', vars: { id: request.id } },
        },
        level: stopped ? 'info' : 'error',
      });
    },
  };
}

/** Standalone entry; requires `dependencies.platform` for native path resolution. */
export function createHeadlessRunnersCommand(
  dependencies: RunnerDependencies,
  options?: HeadlessRunnersCommandOptions,
): PoHeadlessCommand {
  const host = requireRunnerHostPlatform(dependencies.platform, 'createHeadlessRunnersCommand');
  return createBoundHeadlessRunnersCommand(host.path.resolve, dependencies, options);
}
