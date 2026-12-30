import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';

import { ComputerUseBackendError } from '../../dataTypes/computerUseErrors';
import { runAgentDesktop } from './agentDesktopCli';
import type { AgentDesktopCursorSession } from './agentDesktopWrapper';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_PNG_BYTES = 6 * 1024 * 1024;
const MAX_DIMENSION = 16_384;

/**
 * Capture by exact window ID. The caller verifies the approved owner before and after capture.
 * An app name is not a process selector: agent-desktop rejects duplicate app names before resolving the window ID.
 */
export async function captureAgentDesktopWindow(input: {
  readonly executable: string;
  readonly session: AgentDesktopCursorSession;
  readonly windowId: string;
  readonly output: string;
  readonly signal: AbortSignal;
}) {
  if (!/^w-[0-9]+$/u.test(input.windowId) || !path.isAbsolute(input.output))
    throw new ComputerUseBackendError({
      code: 'target_invalid',
      message: 'An exact authorized window and private output are required.',
    });
  let valid = false;
  try {
    const result = await runAgentDesktop(
      input.executable,
      ['screenshot', `--window-id=${input.windowId}`, `--session=${input.session.sessionId}`, input.output],
      'screenshot',
      {
        cwd: input.session.stateRoot,
        env: { AGENT_DESKTOP_HOME: input.session.stateRoot },
        signal: input.signal,
        timeoutMs: 12_000,
        maxBuffer: 64 * 1024,
      },
    );
    input.signal.throwIfAborted();
    if (!result.ok || result.data.path !== input.output || result.data.format !== 'png')
      throw new ComputerUseBackendError({
        code: 'target_lost',
        message: 'The approved window screenshot is unavailable.',
      });
    const file = await open(input.output, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 24 || stat.size > MAX_PNG_BYTES) throw new Error('Unexpected screenshot size.');
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (
        bytesRead !== stat.size ||
        !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
        bytes.toString('ascii', 12, 16) !== 'IHDR' ||
        width < 1 ||
        height < 1 ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION ||
        width !== result.data.width ||
        height !== result.data.height
      )
        throw new Error('Unexpected screenshot format.');
      input.signal.throwIfAborted();
      valid = true;
      return { bytes, width, height };
    } finally {
      await file.close();
    }
  } finally {
    if (!valid) await rm(input.output, { force: true });
  }
}
