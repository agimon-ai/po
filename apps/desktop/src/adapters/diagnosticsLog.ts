import { createWriteStream, mkdirSync, renameSync, type WriteStream } from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export interface DiagnosticsLog {
  file: string;
  write(message: string): void;
}

/**
 * The log that "Open log" opens: what Po and its two processes reported, one file for this launch and one for
 * the previous. A full file is rotated the same way, so the newest lines are always kept.
 */
export function createDiagnosticsLog(directory: string, maxBytes = MAX_LOG_BYTES): DiagnosticsLog {
  const file = path.join(directory, 'desktop.log');
  let stream: WriteStream | undefined;
  let bytes = 0;

  const open = (): void => {
    stream?.end();
    stream = undefined;
    bytes = 0;
    try {
      // sync: the first lines are written before anything can wait for the file.
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        // sync: the rename must land before the new file is opened under the same name.
        renameSync(file, path.join(directory, 'desktop.previous.log'));
      } catch {
        // No earlier log.
      }
      stream = createWriteStream(file, { flags: 'a', mode: 0o600 });
      // Logging is best effort; standard error still has every line.
      stream.on('error', () => {
        stream = undefined;
      });
    } catch {
      stream = undefined;
    }
  };

  open();
  return {
    file,
    write: (message) => {
      if (bytes >= maxBytes) open();
      const line = `${new Date().toISOString()} ${message}\n`;
      bytes += Buffer.byteLength(line);
      stream?.write(line);
    },
  };
}
