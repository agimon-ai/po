import { appendFile, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ComputerUseStopResult } from '../../types/computerUse';
import { captureAgentDesktopWindow } from './agentDesktopScreenshot';

const MAX_EVENTS = 20_000;
const MAX_IMAGES = 32;

export function createComputerUseTrace(directory: string) {
  const tracePath = path.join(directory, 'trace.jsonl');
  const windows: NonNullable<ComputerUseStopResult['windows']>[number][] = [];
  let events = 0;
  let sealed = false;
  let pending: Promise<void> | undefined;
  return {
    async seal() {
      sealed = true;
      await pending;
    },
    async record(
      input: Parameters<typeof captureAgentDesktopWindow>[0] extends infer P ? Omit<P, 'output'> : never,
      sequence: number,
      started: number,
      outcome: 'succeeded' | 'failed' | 'uncertain',
      verify: () => Promise<unknown>,
    ) {
      if (sealed || input.signal.aborted || events >= MAX_EVENTS) return;
      const task = async () => {
        // Only Po-owned metadata. Never serialize CLI output, action parameters, app text, or refs.
        const metadata = {
          event: 'action',
          sequence,
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          outcome,
        };
        await appendFile(tracePath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
        events += 1;
        if (outcome !== 'succeeded' || sealed || input.signal.aborted || windows.length >= MAX_IMAGES) return;
        const output = path.join(directory, `window-${sequence}.png`);
        try {
          await verify();
          const { width, height } = await captureAgentDesktopWindow({ ...input, output });
          await verify();
          if (sealed || input.signal.aborted) throw new Error('Capture ended.');
          windows.push({ kind: 'window_png', contentType: 'image/png', path: output, sequence, width, height });
        } catch {
          // Image capture is optional. Never publish a file for an unverified window.
          await rm(output, { force: true });
        }
      };
      pending = task();
      try {
        await pending;
      } finally {
        pending = undefined;
      }
    },
    receipt(): Pick<ComputerUseStopResult, 'trace' | 'windows'> {
      return {
        ...(events === 0
          ? {}
          : { trace: { kind: 'trace_jsonl', contentType: 'application/x-ndjson', path: tracePath } }),
        ...(windows.length === 0 ? {} : { windows: [...windows] }),
      };
    },
  };
}
