import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';
import { Effect } from 'effect';

import { BASH_TOOL_LABEL, BASH_TOOL_NAME } from '../../constants/bashTool';
import { RUNNER_UNAVAILABLE_MESSAGE } from '../../constants/runners';
import { RunnerRefusal } from '../../dataTypes/runnerBoundaryFailure';
import { type BashParams, BashParamsSchema } from '../../schemas/bashTool';
import {
  ENVIRONMENT_CHANGED_MESSAGE,
  readShellBinding,
  resolveShellSnapshot,
  sameEnvironmentBinding,
} from '../environmentBinding';
import type { RunnerEffects } from '../runnerEffects';
import { appendEdgeOutput } from './output';
import type { EdgeBashOptions, EdgeRunnerRecord } from './type';

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 3600;
/** Characters of combined output kept from the end of the last command. */
const MAX_OUTPUT_CHARS = 32 * 1024;
const FOREGROUND_ONLY =
  'Background and interactive commands are not available on this host. Run the command in the foreground.';

/**
 * `bash` for hosts without Runner's process supervisor (the Cloudflare Worker): each command runs in the
 * session's `po/shell`, in order, stopping on the first failure. Without a shell it refuses as before.
 */
export function createEdgeBashTool(
  effects: Pick<RunnerEffects, 'run'>,
  options: EdgeBashOptions,
): PoHeadlessTool<typeof BashParamsSchema> {
  return {
    name: BASH_TOOL_NAME,
    label: BASH_TOOL_LABEL,
    description:
      'Execute an array of Bash commands in order in the current working directory, stopping on first failure. Returns the exit codes and the bounded output of the last executed command. Foreground only.',
    promptSnippet: 'Execute short foreground shell commands with bounded output',
    promptGuidelines: [
      'For the bash tool, always pass command as an array, including for one command.',
      `Each command stops after its timeout (default ${DEFAULT_TIMEOUT_SECONDS} seconds). There are no background runners or interactive terminals here.`,
    ],
    parameters: BashParamsSchema,
    executionMode: 'serial',
    execute: (
      _toolCallId: string,
      params: BashParams,
      callSignal: AbortSignal | undefined,
      _onUpdate: unknown,
      context: PoHeadlessExecutionContext,
    ) =>
      effects.run(
        Effect.gen(function* () {
          const lifetime = AbortSignal.any([options.signal, ...(callSignal ? [callSignal] : [])]);
          lifetime.throwIfAborted();
          if (params.background || params.interactive) throw new RunnerRefusal({ message: FOREGROUND_ONLY });
          const shell = options.shell();
          if (!shell) throw new RunnerRefusal({ message: RUNNER_UNAVAILABLE_MESSAGE });
          // Check the entire batch before reading the session environment or launching its first command.
          const commands = [...params.command];
          const cwd = context.cwd;
          const authorize = (command: string) => {
            if (shell.authorizeCommand?.(command, cwd, 'edge-bash') !== true)
              throw new RunnerRefusal({ message: '403: untrusted-project commands require an isolated runner.' });
          };
          commands.forEach(authorize);
          const seconds = Math.min(Math.max(params.timeout ?? DEFAULT_TIMEOUT_SECONDS, 1), MAX_TIMEOUT_SECONDS);
          const env = shell.hostManagedEnvironment
            ? {}
            : Object.fromEntries(
                Object.entries(context.environment).filter(
                  (entry): entry is [string, string] => entry[1] !== undefined,
                ),
              );
          const exits: string[] = [];
          let exitCode: number | null = null;
          let expectedExitCount = 0;
          let failed = false;
          let interrupted = false;
          let output = '';
          let truncated = false;
          let batchBinding: PoShellEnvironmentBinding | undefined = shell.hostManagedEnvironment
            ? yield* readShellBinding(options.variables?.(), { allowSnapshotFallback: false })
            : undefined;
          let hasBatchBinding = shell.hostManagedEnvironment && batchBinding !== undefined;
          for (const [index, command] of commands.entries()) {
            // A lease can expire or be revoked while the previous command runs.
            lifetime.throwIfAborted();
            authorize(command);
            let activeBinding: PoShellEnvironmentBinding | undefined = batchBinding;
            let variables: Readonly<Record<string, string>> = {};
            if (shell.hostManagedEnvironment) {
              if (hasBatchBinding) {
                const current = yield* readShellBinding(options.variables?.(), { allowSnapshotFallback: false });
                if (!sameEnvironmentBinding(batchBinding, current)) {
                  interrupted = true;
                  failed = true;
                  exits.push(ENVIRONMENT_CHANGED_MESSAGE);
                  break;
                }
                activeBinding = current;
              }
            } else {
              const resolved = yield* resolveShellSnapshot(options.variables?.());
              if (index === 0 && !hasBatchBinding && resolved.binding) {
                batchBinding = resolved.binding;
                hasBatchBinding = true;
              } else if (hasBatchBinding && !sameEnvironmentBinding(batchBinding, resolved.binding)) {
                interrupted = true;
                failed = true;
                exits.push(ENVIRONMENT_CHANGED_MESSAGE);
                break;
              }
              activeBinding = resolved.binding;
              variables = resolved.variables ?? {};
            }
            lifetime.throwIfAborted();
            output = '';
            truncated = false;
            const deadline = AbortSignal.timeout(seconds * 1000);
            const stopped = new AbortController();
            const signal = AbortSignal.any([lifetime, deadline, stopped.signal]);
            const record: EdgeRunnerRecord = {
              run: {
                id: crypto.randomUUID(),
                name: command,
                command,
                cwd,
                pid: 0,
                backend: 'native',
                interactive: false,
                promoted: false,
                state: 'running',
                startedAt: new Date().toISOString(),
                logPath: '',
                ...(activeBinding ? { environmentBinding: activeBinding } : {}),
              },
              stop: () => stopped.abort(new RunnerRefusal({ message: 'The runner was stopped.' })),
              output: '',
              truncated: false,
              droppedBytes: 0,
            };
            const runners = options.runners;
            if (runners) runners.available = true;
            runners?.runs.set(record.run.id, record);
            runners?.publish();
            const finish = async (reason: NonNullable<typeof record.run.exit>['reason'], code: number | null) => {
              record.run.state = 'completed';
              record.run.exit = { reason, code, signal: null, finishedAt: new Date().toISOString() };
              runners?.publish();
              await runners?.finished?.(record);
            };
            const result = yield* Effect.promise(() =>
              shell.exec(
                command,
                {
                  cwd,
                  env: { ...env, ...variables },
                  inheritEnv: false,
                  onOutput: (text) => {
                    appendEdgeOutput(record, text, MAX_OUTPUT_CHARS);
                    output = record.output;
                    truncated = record.truncated;
                    runners?.publish();
                  },
                },
                withAbortSignal(signal, BACKGROUND_CONTEXT),
              ),
            ).pipe(
              Effect.onError(() =>
                Effect.promise(() =>
                  finish(deadline.aborted ? 'timed_out' : signal.aborted ? 'stopped' : 'launcher_error', null),
                ),
              ),
            );
            if (!result.ok && result.error.code === 'shell_unavailable') {
              runners?.runs.delete(record.run.id);
              if (runners) runners.available = false;
              runners?.publish();
              throw new RunnerRefusal({ message: RUNNER_UNAVAILABLE_MESSAGE });
            }
            yield* Effect.promise(() =>
              finish(
                deadline.aborted
                  ? 'timed_out'
                  : signal.aborted
                    ? 'stopped'
                    : result.ok
                      ? result.value.exitCode === 0 || result.value.exitCode === params.expectedExitCodes?.[index]
                        ? 'completed'
                        : 'failed'
                      : 'launcher_error',
                result.ok ? result.value.exitCode : null,
              ),
            );
            lifetime.throwIfAborted();
            failed = record.run.exit?.reason !== 'completed';
            exitCode = result.ok ? result.value.exitCode : null;
            if (!result.ok) {
              if (record.run.exit?.reason === 'timed_out') {
                exits.push(`$ ${command}\n(timed out after ${seconds} seconds)`);
                break;
              }
              if (record.run.exit?.reason === 'stopped' && stopped.signal.aborted) {
                exits.push(`$ ${command}\n(stopped)`);
                break;
              }
              throw result.error;
            }
            exits.push(`$ ${command}\n(exit ${result.value.exitCode})`);
            if (failed) break;
            if (exitCode !== 0) expectedExitCount++;
          }
          const tail = (truncated ? '[earlier output truncated]\n' : '') + output;
          return {
            ...(failed ? { isError: true } : {}),
            details: {
              expected_exit_count: expectedExitCount,
              ...(interrupted ? { interrupted: true } : {}),
              ...(exitCode === null ? {} : { exitCode, exit_code: exitCode }),
            },
            content: [{ type: 'text' as const, text: [...exits, tail].filter(Boolean).join('\n') }],
          };
        }),
      ),
  };
}
