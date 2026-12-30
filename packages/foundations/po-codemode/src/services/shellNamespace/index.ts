import { definePromptTemplate } from '@agimon-ai/po-config/inputTemplate';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';
import { Effect } from 'effect';

import type { ShellBashRequest, ShellBashResult, ShellNamespaceOptions } from './type';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_COMMAND_CHARS = 64 * 1024;
export const MAX_SHELL_SAFETY_BYTES = 2 * 1024 * 1024;
const TRUNCATED = '\n[truncated]';
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Longest prefix of text within maxBytes UTF-8 bytes, never splitting a surrogate pair. */
function sliceUtf8Bytes(text: string, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', bytes: 0, truncated: text.length > 0 };
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    let stepBytes: number;
    let stepChars = 1;
    if (code < 0x80) stepBytes = 1;
    else if (code < 0x800) stepBytes = 2;
    else if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
      stepBytes = 4;
      stepChars = 2;
    } else {
      stepBytes = 3;
    }
    if (bytes + stepBytes > maxBytes) {
      // safety-cap: enforces MAX_SHELL_SAFETY_BYTES UTF-8 process buffer limit
      return { text: text.slice(0, index), bytes, truncated: true };
    }
    bytes += stepBytes;
    if (stepChars === 2) index++;
  }
  return { text, bytes, truncated: false };
}
const ENVIRONMENT_CHANGED_MESSAGE = 'Environment changed. Start this action again.';
const copyBinding = (binding: PoShellEnvironmentBinding): PoShellEnvironmentBinding => ({
  profileId: binding.profileId,
  generation: binding.generation,
});
const matchesBinding = (expected: PoShellEnvironmentBinding, actual: PoShellEnvironmentBinding): boolean =>
  expected.profileId === actual.profileId && expected.generation === actual.generation;
const environmentChangedError = (): Error => new Error(ENVIRONMENT_CHANGED_MESSAGE);
const renderShell = definePromptTemplate(
  'shell.bash(command) takes a single command string (not an array) and {{ behavior }}.',
  ['behavior'] as const,
);
const declarations = (description: string) => `declare const shell: {
  /** ${description} Pass a single command string (not an array) or { command, timeoutMs? } (1..120000 ms). expectedExitCode accepts one additional normal completion code (1..125) without changing the returned exitCode. */
  bash(input: string | { command: string; timeoutMs?: number; expectedExitCode?: number }): Promise<ShellBashResult>;
  /** Alias of bash. */
  run(input: string | { command: string; timeoutMs?: number; expectedExitCode?: number }): Promise<ShellBashResult>;
};
interface ShellBashResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  runnerId?: string;
  logPath?: string;
  truncated?: boolean;
  /** Set when the command ran past timeoutMs and was stopped. stdout and stderr hold the output captured until then. */
  timedOut?: true;
}`;

export const foregroundShell = {
  summary: 'Run Bash in the foreground.',
  declarations: declarations(
    'Run a foreground command with separate streams. A command past timeoutMs is stopped and returns timedOut: true with its partial output.',
  ),
};

function request(input: unknown): ShellBashRequest {
  // A bare command string is unambiguous; agents often pass one.
  if (typeof input === 'string') input = { command: input };
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw Object.assign(
      new TypeError('shell.bash expects a command string or { command: string, timeoutMs?: number } (not an array).'),
      { code: 'member/invalid_args', ran: false },
    );
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'command' && key !== 'timeoutMs' && key !== 'expectedExitCode'))
    throw Object.assign(new TypeError('shell.bash accepts only command, timeoutMs and expectedExitCode.'), {
      code: 'member/invalid_args',
      ran: false,
    });
  if (Array.isArray(value.command))
    throw Object.assign(
      new TypeError('shell.bash command must be a single command string, not an array (unlike the bash tool).'),
      { code: 'member/invalid_args', ran: false },
    );
  if (typeof value.command !== 'string' || !value.command.trim() || value.command.length > MAX_COMMAND_CHARS)
    throw Object.assign(
      new TypeError(`shell.bash command must be a non-empty string of at most ${MAX_COMMAND_CHARS} characters.`),
      { code: 'member/invalid_args', ran: false },
    );
  if (
    value.timeoutMs !== undefined &&
    (!Number.isInteger(value.timeoutMs) || Number(value.timeoutMs) < 1 || Number(value.timeoutMs) > MAX_TIMEOUT_MS)
  )
    throw Object.assign(new RangeError(`shell.bash timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`), {
      code: 'member/invalid_args',
      ran: false,
    });
  const expected = value.expectedExitCode;
  if (
    expected !== undefined &&
    (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1 || expected > 125)
  )
    throw Object.assign(new RangeError('expectedExitCode must be an integer from 1 to 125.'), {
      code: 'member/invalid_args',
      ran: false,
    });
  return { command: value.command, timeoutMs: value.timeoutMs as number | undefined, expectedExitCode: expected };
}

/** Explicit deadlines use the foreground transport. Runner owns automatic promotion. */
export function createShellNamespace(options: ShellNamespaceOptions): PoCodemodeNamespace {
  // Capability inspection can run during provider replacement. Never use this fallback for dispatch.
  const hasRunnerMetadata = (): boolean => {
    if (options.hasSupervised) return options.hasSupervised();
    try {
      return Boolean(options.supervised?.());
    } catch (error) {
      if (isReloading(error)) return false;
      throw error;
    }
  };
  const hasShellMetadata = (): boolean => {
    if (options.hasShell) return options.hasShell();
    try {
      return Boolean(options.shell());
    } catch (error) {
      if (isReloading(error)) return false;
      throw error;
    }
  };
  return {
    name: 'shell',
    safeParseArgs(member, args) {
      if (member !== 'bash' && member !== 'run') return { success: true, args };
      if (args.length !== 1)
        return {
          success: false,
          hint: 'Pass one command or { command, timeoutMs }. Do not pass a second options argument.',
        };
      const raw = args[0];
      const input =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? ({ ...raw } as Record<string, unknown>) : raw;
      const warnings: string[] = [];
      if (
        input &&
        typeof input === 'object' &&
        'command' in input &&
        Array.isArray(input.command) &&
        input.command.length === 1 &&
        typeof input.command[0] === 'string'
      ) {
        input.command = input.command[0];
        warnings.push('unwrapped a single command. Use { command: string }, not the bash tool array.');
      }
      try {
        request(input);
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return { success: false, hint: error.message };
        throw error;
      }
      return { success: true, args: [input], warnings };
    },
    get childTools() {
      return options.bashActive?.() && hasShellMetadata() ? ['bash'] : [];
    },
    promptPriority: 20,
    access: { caller: 'any', childScope: 'honors-run-child', effect: 'write' },
    eligible: (tools) => options.bashActive?.(tools) === true && (hasShellMetadata() || hasRunnerMetadata()),
    get promptGuideline() {
      return renderShell({
        behavior: hasRunnerMetadata() ? 'auto-promotes with Runner' : 'runs foreground commands',
      });
    },
    get summary() {
      return hasRunnerMetadata() ? 'Run Bash with automatic background promotion.' : foregroundShell.summary;
    },
    get declarations() {
      return hasRunnerMetadata()
        ? declarations(
            'Long commands return runnerId and combined logs. Set timeoutMs for foreground only with separate streams; a command past timeoutMs is stopped and returns timedOut: true with its partial output.',
          )
        : foregroundShell.declarations;
    },
    portable: true,
    bind(run) {
      if (run.sessionId !== options.context.sessionId) throw new Error('Shell namespace belongs to another session.');
      const expectedBinding = run.environmentBinding ? copyBinding(run.environmentBinding) : undefined;
      const disposal = new AbortController();
      const lifetime = AbortSignal.any([run.signal, disposal.signal]);
      run.onDispose(() => disposal.abort(new Error('Shell namespace run is disposed.')));
      const bash = async (input: unknown): Promise<ShellBashResult> => {
        lifetime.throwIfAborted();
        const params = request(input);
        const shell = options.shell();
        const supervised = params.timeoutMs === undefined && run.caller === 'main' ? options.supervised?.() : undefined;
        const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const output = { stdout: '', stderr: '' };
        const outputBytes = { stdout: 0, stderr: 0 };
        const truncated = { stdout: false, stderr: false };
        const started = Date.now();
        let ok = false;
        let failure: string | undefined;
        try {
          if (run.child?.verify && !(await run.child.verify('bash')))
            throw new Error('Parent permission revoked for shell.bash');
          if (run.child?.allows?.('bash') === false || options.bashActive?.(run.callerToolNames) !== true)
            throw new Error('shell.bash needs the bash tool in this session.');
          if (supervised) {
            if (expectedBinding !== undefined) {
              const profile = options.variables?.();
              if (!profile) throw environmentChangedError();
              if (profile.binding) {
                const actual = await options.run(profile.binding());
                if (!matchesBinding(expectedBinding, actual)) throw environmentChangedError();
              } else if (profile.snapshot) {
                const actual = await options.run(profile.snapshot());
                if (!matchesBinding(expectedBinding, actual)) throw environmentChangedError();
              } else {
                throw environmentChangedError();
              }
              lifetime.throwIfAborted();
            }
            const result = expectedBinding
              ? await supervised.run(params.command, lifetime, copyBinding(expectedBinding))
              : await supervised.run(params.command, lifetime);
            if (result.kind === 'promoted') {
              ok = true;
              run.note?.(`Background runner ${result.id}; inspect with runner.logs({ id: '${result.id}' }).`);
              return { stdout: '', stderr: '', exitCode: null, runnerId: result.id, logPath: result.logPath };
            }
            ok =
              result.exitCode === 0 ||
              (params.expectedExitCode !== undefined && result.exitCode === params.expectedExitCode);
            const capped = sliceUtf8Bytes(result.output, MAX_SHELL_SAFETY_BYTES);
            return {
              stdout: capped.text + (capped.truncated ? TRUNCATED : ''),
              stderr: '',
              exitCode: result.exitCode,
              ...(result.logPath === undefined ? {} : { logPath: result.logPath }),
              ...(capped.truncated ? { truncated: true } : {}),
            };
          }
          if (!shell) throw new Error('Shell commands are not available on this host.');
          return await options.run(
            Effect.scoped(
              Effect.gen(function* () {
                // Abort the host command at the deadline, but wait for its cleanup before returning.
                const deadline = new AbortController();
                const signal = AbortSignal.any([lifetime, deadline.signal]);
                yield* Effect.forkScoped(
                  Effect.sleep(timeoutMs).pipe(
                    Effect.map(() =>
                      deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
                    ),
                  ),
                );
                // A deadline is an expected outcome, not a plugin defect: return it as data with the output captured so far.
                const timedOut = (): ShellBashResult => {
                  failure = `Timed out after ${timeoutMs} ms`;
                  const hint =
                    run.caller === 'main' && hasRunnerMetadata()
                      ? '; omit timeoutMs to let long commands continue in the background'
                      : '';
                  const stderr = output.stderr + (truncated.stderr ? TRUNCATED : '');
                  const isTruncated = truncated.stdout || truncated.stderr;
                  return {
                    stdout: output.stdout + (truncated.stdout ? TRUNCATED : ''),
                    stderr: `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}[timed out after ${timeoutMs} ms${hint}]`,
                    exitCode: null,
                    timedOut: true,
                    ...(isTruncated ? { truncated: true } : {}),
                  };
                };
                const profile = run.child ? undefined : options.variables?.();
                let variables: Readonly<Record<string, string>> = {};
                if (shell.hostManagedEnvironment && !run.child) {
                  if (expectedBinding !== undefined) {
                    if (!profile) throw environmentChangedError();
                    if (profile.binding) {
                      const actual = yield* profile.binding();
                      if (!matchesBinding(expectedBinding, actual)) throw environmentChangedError();
                    } else if (profile.snapshot) {
                      const actual = yield* profile.snapshot();
                      if (!matchesBinding(expectedBinding, actual)) throw environmentChangedError();
                    } else {
                      throw environmentChangedError();
                    }
                  }
                } else if (profile) {
                  if (profile.snapshot) {
                    const snapshot = yield* profile.snapshot();
                    if (expectedBinding !== undefined && !matchesBinding(expectedBinding, snapshot))
                      throw environmentChangedError();
                    variables = snapshot.variables;
                  } else if (profile.binding) {
                    const actual = yield* profile.binding();
                    if (expectedBinding !== undefined && !matchesBinding(expectedBinding, actual))
                      throw environmentChangedError();
                    variables = yield* profile.variables();
                  } else {
                    if (expectedBinding !== undefined) throw environmentChangedError();
                    variables = yield* profile.variables();
                  }
                } else if (expectedBinding !== undefined && !run.child) {
                  throw environmentChangedError();
                }
                if (deadline.signal.aborted && !lifetime.aborted) return timedOut();
                lifetime.throwIfAborted();
                const settled = yield* Effect.promise(() =>
                  shell
                    .exec(
                      params.command,
                      {
                        cwd: run.child?.cwd ?? options.context.cwd,
                        env: Object.fromEntries(
                          Object.entries({
                            ...(run.child?.environment ?? options.context.environment),
                            ...variables,
                          }).filter((entry): entry is [string, string] => entry[1] !== undefined),
                        ),
                        inheritEnv: false,
                        onOutput: (text, _context, { stream }) => {
                          if (truncated[stream]) return;
                          const remaining = MAX_SHELL_SAFETY_BYTES - outputBytes[stream];
                          const capped = sliceUtf8Bytes(text, remaining);
                          output[stream] += capped.text;
                          outputBytes[stream] += capped.bytes;
                          if (capped.truncated) truncated[stream] = true;
                        },
                      },
                      withAbortSignal(signal, BACKGROUND_CONTEXT),
                    )
                    .then(
                      (value) => ({ value }),
                      (error: unknown) => ({ error }),
                    ),
                );
                if (deadline.signal.aborted && !lifetime.aborted) return timedOut();
                lifetime.throwIfAborted();
                if ('error' in settled) throw settled.error;
                const { exitCode } = getOrThrow(settled.value);
                ok = exitCode === 0 || (params.expectedExitCode !== undefined && exitCode === params.expectedExitCode);
                const isTruncated = truncated.stdout || truncated.stderr;
                return {
                  stdout: output.stdout + (truncated.stdout ? TRUNCATED : ''),
                  stderr: output.stderr + (truncated.stderr ? TRUNCATED : ''),
                  exitCode,
                  ...(isTruncated ? { truncated: true } : {}),
                };
              }),
            ),
          );
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          run.record?.({
            name: 'shell.bash',
            tool: 'shell',
            args: supervised ? {} : { timeoutMs },
            ok,
            ms: Date.now() - started,
            ...(failure === undefined ? {} : { error: failure }),
          });
        }
      };
      // `run` is the name agents guess first; it is the same call.
      return { bash, run: bash };
    },
  };
}
