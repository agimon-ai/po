/**
 * The `/runners start` line the runners panel's command bar sends.
 *
 * WHY THE BUILDER LIVES HERE AND THE PARSER DOES NOT:
 * Cockpit code is compiled into the host bundle and may import only this
 * package's own web and type modules, so it cannot share the session's parser
 * in src/services. The two are pinned together by a test that parses what this
 * writes, which is the only guarantee that matters: the line has to survive
 * the trip.
 */

export const RUNNERS_START_LINE = '/runners start';
/** A persistent login shell for the direct shell action in Runner Space. */
export const RUNNER_SHELL_COMMAND = 'exec "${SHELL:-/bin/bash}" -l';
/** Ends the options and begins the command; the command may hold `=` and flags of its own. */
export const RUNNERS_COMMAND_SEPARATOR = '--';

export interface RunnerLaunchRequest {
  command: string;
  cwd?: string;
  name?: string;
  interactive?: boolean;
  /** A terminal when rmux or tmux is available, plain output otherwise. */
  preferInteractive?: boolean;
}

/** The no-form launch used when a reader asks for a shell rather than a command. */
export const RUNNER_SHELL_REQUEST: RunnerLaunchRequest = {
  command: RUNNER_SHELL_COMMAND,
  name: 'shell',
  interactive: true,
};

/**
 * What the runners panel's Run sends: the typed command on a terminal when
 * one is available, or a login shell when nothing was typed.
 */
export function runnerRunRequest(command: string, cwd: string): RunnerLaunchRequest {
  const where = cwd.trim() === '' ? {} : { cwd };
  return command.trim() === '' ? { ...RUNNER_SHELL_REQUEST, ...where } : { command, ...where, preferInteractive: true };
}

/** Quotes a value that carries whitespace, which is how a value survives tokenizing. */
function quote(value: string): string {
  return /\s/u.test(value) ? `"${value}"` : value;
}

export function runnerLaunchLine(request: RunnerLaunchRequest): string {
  const cwd = request.cwd?.trim() ?? '';
  const name = request.name?.trim() ?? '';
  const pairs = [
    ...(name === '' ? [] : [`name=${quote(name)}`]),
    ...(cwd === '' ? [] : [`cwd=${quote(cwd)}`]),
    ...(request.interactive === true
      ? ['interactive=true']
      : request.preferInteractive === true
        ? ['interactive=prefer']
        : []),
  ];
  // The separator is always written, even with no options before it, so the
  // command is never re-read as a `key=value` pair.
  return [RUNNERS_START_LINE, ...pairs, RUNNERS_COMMAND_SEPARATOR, request.command.trim()].join(' ');
}
