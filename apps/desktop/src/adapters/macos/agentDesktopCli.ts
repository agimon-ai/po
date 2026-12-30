import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { AgentDesktopProtocolError } from '../../dataTypes/computerUseErrors';
const execute = promisify(execFile);

export type AgentDesktopResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly error: Record<string, unknown> | undefined };

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Runs one fixed-argv agent-desktop command and decodes its single JSON envelope.
 * A refusal is returned only when the process and envelope agree on failure: a non-zero exit with
 * `ok: false`, or `ok: false` alone. A success envelope with a non-zero exit, or anything malformed, throws.
 */
export async function runAgentDesktop(
  executable: string,
  args: readonly string[],
  command: string,
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly stdin?: string;
    readonly timeoutMs: number;
    readonly maxBuffer: number;
  },
): Promise<AgentDesktopResult> {
  if (options.signal?.aborted === true) throw new AgentDesktopProtocolError({ cancelled: true });
  let stdout: string;
  let exitedNonZero = false;
  try {
    const pending = execute(executable, [...args], {
      cwd: options.cwd,
      // No inherited trace/session options, loader settings or credentials.
      env: options.env,
      timeout: options.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxBuffer,
      signal: options.signal,
    });
    if (options.stdin !== undefined) {
      const input = pending.child.stdin;
      if (!input) {
        pending.child.kill('SIGKILL');
      } else {
        // A child can refuse arguments and close its input before reading. Its envelope owns the result.
        input.on('error', () => undefined);
        input.end(options.stdin, 'utf8');
      }
    }
    ({ stdout } = await pending);
  } catch (error) {
    const output = (error as { stdout?: unknown }).stdout;
    if (typeof output !== 'string' || typeof (error as { code?: unknown }).code !== 'number')
      throw new AgentDesktopProtocolError({ cancelled: (options.signal as AbortSignal | undefined)?.aborted === true });
    stdout = output;
    exitedNonZero = true;
  }
  let envelope: Record<string, unknown> | undefined;
  try {
    envelope = record(JSON.parse(stdout));
  } catch {
    envelope = undefined;
  }
  if (envelope?.version !== '2.6' || envelope.command !== command || typeof envelope.ok !== 'boolean')
    throw new AgentDesktopProtocolError({ cancelled: false });
  if (envelope.ok === false) return { ok: false, error: record(envelope.error) };
  // v1.3.1 lists windows as a bare array; all other supported commands have object data.
  const data =
    command === 'list-windows' && Array.isArray(envelope.data) ? { windows: envelope.data } : record(envelope.data);
  if (exitedNonZero || !data) throw new AgentDesktopProtocolError({ cancelled: false });
  return { ok: true, data };
}
