import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MAX_LINES = 500;
const sourceDirectory = path.resolve(import.meta.dirname, '../../src');

// Every source file is split under the limit; keep this list empty (no exemptions).
const OVERSIZED: Readonly<Record<string, number>> = {};

/** Physical lines, counting a final line without a trailing newline. */
function physicalLines(text: string): number {
  if (text.length === 0) return 0;
  const breaks = text.match(/\n/gu)?.length ?? 0;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe('po-core source file size', () => {
  it('counts physical lines', () => {
    expect(physicalLines('')).toBe(0);
    expect(physicalLines('a')).toBe(1);
    expect(physicalLines('a\n')).toBe(1);
    expect(physicalLines('a\r\nb')).toBe(2);
    expect(physicalLines('\n\n')).toBe(2);
  });

  it(`keeps new files at or under ${String(MAX_LINES)} lines and never grows an oversized one`, async () => {
    const violations: string[] = [];
    for (const file of await sourceFiles(sourceDirectory)) {
      const relative = path.relative(sourceDirectory, file).split(path.sep).join('/');
      const lines = physicalLines(await readFile(file, 'utf8'));
      const ceiling = Math.max(MAX_LINES, OVERSIZED[relative] ?? 0);
      if (lines > ceiling) violations.push(`${relative}: ${String(lines)} > ${String(ceiling)}`);
    }
    expect(violations).toEqual([]);
  });
});
