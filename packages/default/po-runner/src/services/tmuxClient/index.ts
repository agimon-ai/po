import type { ITmuxClient, TmuxResult } from '../../types/tmuxClient';
import type { RunnerEffects } from '../runnerEffects';
import { requireRunnerHostPlatform, runExecFile, type RunnerHostPlatform } from '../runnerPlatform';

const TMUX_BINARY = 'tmux';
const SOCKET_OPTION = '-L';
/** Long enough for a loaded server, short enough that a hung tmux is not fatal. */
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MISSING_SERVER_PATTERN = /^no server running on .+$|^error connecting to .+ \(No such file or directory\)$/;

function isMissingSessionDiagnostic(stderr: string, target: string): boolean {
  const reason = stderr.trim();
  return !reason || reason === `can't find session: ${target}` || MISSING_SERVER_PATTERN.test(reason);
}

function isMissingTargetDiagnostic(stderr: string, target: string): boolean {
  const reason = stderr.trim();
  return (
    isMissingSessionDiagnostic(reason, target) ||
    reason === `can't find window: ${target}` ||
    reason === `can't find pane: ${target}`
  );
}

export class TmuxClient implements ITmuxClient {
  constructor(
    private readonly socket: string,
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly binary = TMUX_BINARY,
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  run(args: readonly string[]): Promise<TmuxResult> {
    const spawnExtended = requireRunnerHostPlatform(this.platform, 'TmuxClient').hostRuntime.spawnExtendedProcess;
    if (spawnExtended === undefined) {
      return Promise.reject(new Error('TmuxClient requires hostRuntime.spawnExtendedProcess.'));
    }
    return runExecFile(spawnExtended, this.binary, [SOCKET_OPTION, this.socket, ...args], {
      env: this.env,
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      effects: this.effects,
    });
  }

  async format(target: string, format: string): Promise<string | undefined> {
    const result = await this.run(['display-message', '-p', '-t', target, '-F', format]);
    if (result.returnCode === 0) return result.stdout.replace(/\n$/, '');
    if (result.returnCode === 1 && isMissingTargetDiagnostic(result.stderr ?? '', target)) return undefined;
    throw new Error('Could not query tmux target');
  }

  async sessionMissing(target: string): Promise<boolean> {
    const result = await this.run(['has-session', '-t', target]);
    if (result.returnCode === 0) return false;
    if (result.returnCode === 1 && isMissingSessionDiagnostic(result.stderr ?? '', target)) return true;
    throw new Error('Could not query tmux session');
  }
}
