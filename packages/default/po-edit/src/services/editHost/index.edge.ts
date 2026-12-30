import { createSerialRunner, type FileSystem } from '@agimon-ai/po-core/platform';
import { createTwoFilesPatch, diffLines, FILE_HEADERS_ONLY } from 'diff';
import { path as posix } from 'virtual:po-worker-path';

// The edge form of ./index: the Worker cannot load Pi, so the diff and patch come from the same `diff` package Pi
// uses, in the same shapes, and the mutation queue is keyed without touching a real filesystem.

/** A unified patch with file headers only, as Pi writes it. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
  return createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
    context: contextLines,
    headerOptions: FILE_HEADERS_ONLY,
  });
}

/**
 * A display diff with line numbers and `contextLines` unchanged lines around each change, and the first changed line
 * of the new file.
 */
export function generateDiffString(
  oldContent: string,
  newContent: string,
  contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } {
  const parts = diffLines(oldContent, newContent);
  const output: string[] = [];
  const width = String(Math.max(oldContent.split('\n').length, newContent.split('\n').length)).length;
  const number = (value: number): string => String(value).padStart(width, ' ');
  let oldLineNumber = 1;
  let newLineNumber = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;

  const show = (rows: readonly string[]): void => {
    for (const row of rows) {
      output.push(` ${number(oldLineNumber)} ${row}`);
      oldLineNumber += 1;
      newLineNumber += 1;
    }
  };
  const skip = (count: number): void => {
    if (count <= 0) return;
    output.push(` ${''.padStart(width, ' ')} ...`);
    oldLineNumber += count;
    newLineNumber += count;
  };

  for (const [index, part] of parts.entries()) {
    const rows = part.value.split('\n');
    if (rows[rows.length - 1] === '') rows.pop();

    if (part.added || part.removed) {
      firstChangedLine ??= newLineNumber;
      for (const row of rows) {
        if (part.added) {
          output.push(`+${number(newLineNumber)} ${row}`);
          newLineNumber += 1;
        } else {
          output.push(`-${number(oldLineNumber)} ${row}`);
          oldLineNumber += 1;
        }
      }
      lastWasChange = true;
      continue;
    }

    const next = parts[index + 1];
    const nextIsChange = next !== undefined && Boolean(next.added || next.removed);
    if (lastWasChange && nextIsChange) {
      if (rows.length <= contextLines * 2) show(rows);
      else {
        show(rows.slice(0, contextLines));
        skip(rows.length - contextLines * 2);
        show(rows.slice(rows.length - contextLines));
      }
    } else if (lastWasChange) {
      show(rows.slice(0, contextLines));
      skip(rows.length - Math.min(contextLines, rows.length));
    } else if (nextIsChange) {
      const skipped = Math.max(0, rows.length - contextLines);
      skip(skipped);
      show(rows.slice(skipped));
    } else {
      oldLineNumber += rows.length;
      newLineNumber += rows.length;
    }
    lastWasChange = false;
  }

  return { diff: output.join('\n'), firstChangedLine };
}

const queues = createSerialRunner();

/**
 * Serialize mutations of one file, in call order. A Worker isolate hosts many Durable Objects, each with its own file
 * namespace, so the key is the namespace id and the resolved path. There are no links to resolve.
 */
export function withFileMutationQueue<T>(filesystem: FileSystem, filePath: string, run: () => Promise<T>): Promise<T> {
  const key = `${filesystem.id}\0${posix.resolve(filePath)}`;
  return queues.forKey(key)(run);
}
