import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readJson as rawReadJson, writeJsonAtomic as rawWriteJsonAtomic } from '../../../../src/services/atomicJson';
import { createTestGitHost } from '../../../support/gitSandbox';

const testHost = createTestGitHost();
const writeJsonAtomic = (file: string, value: unknown) => rawWriteJsonAtomic(file, value, testHost);
const readJson = <T>(file: string) => rawReadJson<T>(file, testHost);

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-atomic-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('writeJsonAtomic', () => {
  it('round-trips through readJson and creates missing directories', async () => {
    const file = path.join(directory, 'nested', 'deeper', 'state.json');
    await writeJsonAtomic(file, { entries: [1, 2], name: 'x' });
    expect(await readJson<{ entries: number[]; name: string }>(file)).toEqual({ entries: [1, 2], name: 'x' });
  });

  it('replaces an existing file and leaves no temporary behind', async () => {
    // The replace is the whole point: a reader must see the old file or the
    // new one, never the scratch file used to make the swap.
    const file = path.join(directory, 'state.json');
    fs.writeFileSync(file, 'this was here first');
    await writeJsonAtomic(file, { generation: 2 });

    expect(await readJson<{ generation: number }>(file)).toEqual({ generation: 2 });
    expect(fs.readdirSync(directory)).toEqual(['state.json']);
  });

  it('keeps concurrent writes independent and leaves a complete document', async () => {
    const file = path.join(directory, 'state.json');
    const values = Array.from({ length: 10 }, (_, generation) => ({ generation }));
    await Promise.all(values.map((value) => writeJsonAtomic(file, value)));
    expect(values).toContainEqual(await readJson(file));
    expect(fs.readdirSync(directory)).toEqual(['state.json']);
  });

  it('writes owner-only, because the registry names local processes', async () => {
    const file = path.join(directory, 'state.json');
    await writeJsonAtomic(file, { secret: true });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('readJson', () => {
  it('treats a missing file as absent rather than throwing', async () => {
    await expect(readJson(path.join(directory, 'nope.json'))).resolves.toBeUndefined();
    expect(await readJson(path.join(directory, 'nope.json'))).toBeUndefined();
  });

  it('treats unparseable content as absent rather than throwing', async () => {
    const file = path.join(directory, 'torn.json');
    fs.writeFileSync(file, '{"entries": [');
    await expect(readJson(file)).resolves.toBeUndefined();
    expect(await readJson(file)).toBeUndefined();
  });

  it('treats a directory in place of the file as absent', async () => {
    const file = path.join(directory, 'a-directory.json');
    fs.mkdirSync(file);
    expect(await readJson(file)).toBeUndefined();
  });
});
