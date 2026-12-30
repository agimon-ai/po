import { mkdtempSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { verifyWrittenSession } from '../session-verify.js';
import { nodeHost } from './node-host.js';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function jsonl(records: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'cb-verify-'));
  directories.push(dir);
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

describe('verifyWrittenSession', () => {
  test('passes a consistent file', () => {
    const path = jsonl([
      { sessionId: 's1', type: 'sdk_metadata' },
      { sessionId: 's1', type: 'sdk_metadata' },
    ]);
    expect(verifyWrittenSession(path, 's1', statSync(path).size, nodeHost.fs)).toEqual([]);
  });

  test('reports a missing file', () => {
    const warnings = verifyWrittenSession('/nonexistent/x.jsonl', 's1', 1, nodeHost.fs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('file missing after save');
  });

  test('reports a byte size mismatch', () => {
    const path = jsonl([{ sessionId: 's1', type: 'sdk_metadata' }]);
    const warnings = verifyWrittenSession(path, 's1', 3, nodeHost.fs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('byte size mismatch');
    expect(warnings[0]).toContain('expected=3');
    expect(warnings[0]).toContain(`actual=${statSync(path).size}`);
  });

  test('reports sessionId drift on the last record', () => {
    const path = jsonl([
      { sessionId: 's1', type: 'sdk_metadata' },
      { sessionId: 'other', type: 'sdk_metadata' },
    ]);
    const warnings = verifyWrittenSession(path, 's1', statSync(path).size, nodeHost.fs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('sessionId drift');
  });

  test('reports malformed JSONL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-verify-'));
    directories.push(dir);
    const path = join(dir, 'bad.jsonl');
    writeFileSync(path, '{broken\n');
    const warnings = verifyWrittenSession(path, 's1', statSync(path).size, nodeHost.fs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('malformed JSONL');
  });
});

test('a complete JSON record without the final newline is torn', () => {
  const path = jsonl([]);
  writeFileSync(path, JSON.stringify({ type: 'sdk_metadata', sessionId: 's1' }));
  expect(verifyWrittenSession(path, 's1', statSync(path).size, nodeHost.fs)[0]).toContain('torn');
});
