import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ComputerUseBackendError } from '../../dataTypes/computerUseErrors';
import { record, runAgentDesktop } from './agentDesktopCli';

const SESSION_ID = /^run-[0-9]+-[0-9]+-[0-9]+$/u;

/** Host-only lifecycle, one private state root per grant. Not wired into the production backend. */
export async function startAgentDesktopSession(executable: string, signal?: AbortSignal) {
  if (!path.isAbsolute(executable))
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'The agent-desktop executable path must be absolute.',
    });
  const checkCancelled = () => {
    if (signal?.aborted === true)
      throw new ComputerUseBackendError({
        code: 'request_cancelled',
        message: 'Cursor session startup was cancelled.',
      });
  };
  checkCancelled();
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'po-agent-desktop-')).catch(() => {
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'Could not create private agent-desktop state.',
    });
  });
  let sessionId: string | undefined;
  let attemptedStart = false;
  let closing: Promise<void> | undefined;

  async function sessionCommand(args: string[]) {
    try {
      const result = await runAgentDesktop(executable, ['session', ...args], 'session', {
        cwd: stateRoot,
        env: { AGENT_DESKTOP_HOME: stateRoot },
        timeoutMs: 15_000,
        maxBuffer: 64 * 1024,
      });
      if (result.ok) return result.data;
    } catch {
      // CLI output can contain paths or sensitive diagnostic details. Do not forward it.
    }
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'An agent-desktop session command failed.',
    });
  }

  async function cleanup() {
    try {
      if (attemptedStart && sessionId === undefined) {
        // Start can save the manifest and spawn the cursor before returning an ID.
        const { sessions } = await sessionCommand(['list']);
        if (!Array.isArray(sessions) || sessions.length > 1) throw new Error('Unexpected private session inventory.');
        if (sessions.length === 1) {
          const id = record(sessions[0])?.session_id;
          if (typeof id !== 'string' || !SESSION_ID.test(id)) throw new Error('Invalid private session ID.');
          sessionId = id;
        }
      }
      if (sessionId !== undefined) {
        const result = await sessionCommand(['end', '--session', sessionId]);
        if (result.session_id !== sessionId || typeof result.ended_at !== 'number')
          throw new Error('Session teardown was not confirmed.');
      }
      await rm(stateRoot, { recursive: true, force: true });
    } catch {
      // Preserve state if teardown was not confirmed, so the same session can still be ended.
      throw new ComputerUseBackendError({
        code: 'outcome_uncertain',
        message: 'Could not confirm agent-desktop cursor session cleanup.',
      });
    }
  }

  const close = () => {
    closing ??= cleanup().catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };

  try {
    checkCancelled();
    attemptedStart = true;
    const result = await sessionCommand(['start', '--no-trace', '--cursor']);
    if (typeof result.session_id === 'string' && SESSION_ID.test(result.session_id)) sessionId = result.session_id;
    if (sessionId === undefined || result.trace !== 'off' || result.artifacts !== 'events' || result.rendered !== true)
      throw new ComputerUseBackendError({
        code: 'desktop_unavailable',
        message: 'Could not verify the private agent-desktop cursor session.',
      });
    checkCancelled();
    return { stateRoot, sessionId, close };
  } catch (error) {
    await close();
    throw error;
  }
}
