import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { writePrivateAtomicJsonAsync } from '../src/exports/atomicJson';
import { testFs, ioContext } from './testFs';

const roots: string[] = [];
function temporaryRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-atomic-json-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const mode = (filePath: string): number => fs.statSync(filePath).mode & 0o777;

describe.each([
  [
    'reference',
    async (_root: string, filePath: string, value: unknown) =>
      writePrivateAtomicJsonAsync(testFs, filePath, value, ioContext, path),
  ],
  [
    'async',
    async (root: string, filePath: string, value: unknown) =>
      writePrivateAtomicJsonAsync(createNodePlatform().env(root), filePath, value, context, path),
  ],
])('writePrivateAtomicJson (%s)', (_name, write) => {
  it('writes owner-only JSON into new private folders and leaves no temporary file', async () => {
    const root = temporaryRoot();
    const filePath = path.join(root, 'a', 'b', 'state.json');
    await write(root, filePath, { secret: 1 });
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{\n  "secret": 1\n}\n');
    expect(mode(filePath)).toBe(0o600);
    expect(mode(path.join(root, 'a'))).toBe(0o700);
    expect(mode(path.join(root, 'a', 'b'))).toBe(0o700);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual(['state.json']);
  });

  it('replaces an existing file and makes it private again', async () => {
    const root = temporaryRoot();
    const filePath = path.join(root, 'state.json');
    fs.chmodSync(root, 0o755);
    fs.writeFileSync(filePath, 'old', { mode: 0o644 });
    await write(root, filePath, { next: true });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ next: true });
    expect(mode(filePath)).toBe(0o600);
    expect(mode(root)).toBe(0o755);
  });
});

describe('writePrivateAtomicJsonAsync concurrency', () => {
  it('applies concurrent writes to one path in call order', async () => {
    const root = temporaryRoot();
    const filePath = path.join(root, 'state.json');
    const env = createNodePlatform().env(root);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) => writePrivateAtomicJsonAsync(env, filePath, { index }, context, path)),
    );
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ index: 19 });
    expect(fs.readdirSync(root)).toEqual(['state.json']);
  });
});
