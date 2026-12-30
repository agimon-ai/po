import process from 'node:process';
import { createInterface as createCallbackInterface } from 'node:readline';
import { createInterface } from 'node:readline/promises';

import type { PoHostTerminalService } from '@agimon-ai/po-contract';

export function createNodeTerminal(io: {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): PoHostTerminalService {
  return {
    get isStdoutTTY() {
      return Boolean((io.stdout as { isTTY?: boolean }).isTTY);
    },
    stdoutSize() {
      const stdout = io.stdout as { columns?: number; rows?: number };
      return { columns: stdout.columns, rows: stdout.rows };
    },
    createLinePrompt() {
      return createCallbackInterface({ input: io.stdin, output: io.stdout });
    },
    async promptLine(prompt, signal) {
      signal?.throwIfAborted();
      const terminal = createInterface({ input: io.stdin, output: io.stdout });
      const interrupted = new AbortController();
      terminal.once('close', () => interrupted.abort());
      terminal.once('SIGINT', () => interrupted.abort());
      try {
        return await terminal.question(prompt, {
          signal: signal ? AbortSignal.any([signal, interrupted.signal]) : interrupted.signal,
        });
      } finally {
        terminal.close();
      }
    },
    async *readLines(signal) {
      signal?.throwIfAborted();
      const lines = createInterface({ input: io.stdin, crlfDelay: Infinity, signal });
      try {
        yield* lines;
      } finally {
        lines.close();
      }
    },
    writeStdout(text) {
      io.stdout.write(text);
    },
    writeStderr(text) {
      io.stderr.write(text);
    },
    emitWarning: (message, code) =>
      code === undefined ? process.emitWarning(message) : process.emitWarning(message, { code }),
  };
}

export const nodeTerminal = createNodeTerminal(process);
