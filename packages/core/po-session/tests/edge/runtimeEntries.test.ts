import { existsSync } from 'node:fs';

import { Effect, Path } from 'effect';
import { expect, it } from 'vitest';

import manifest from '../../package.json';
import runtimeEntries from '../../runtimeEntries.json';
import { parseRecord } from '../../src/services/openSessionRegistry/openSessionRecords';

it('uses only POSIX roots for Worker registry records', () => {
  const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  const isAbsolute = (cwd: string) => {
    const record = { sessionId: 'one', workspaceId: 'w', cwd, name: 'One', createdAt: '2025-01-01' };
    return parseRecord(record, path.isAbsolute) !== undefined;
  };
  expect(isAbsolute('/repo')).toBe(true);
  expect(isAbsolute('C:\\repo')).toBe(false);
  expect(isAbsolute('\\\\server\\share\\repo')).toBe(false);
  expect(isAbsolute('relative')).toBe(false);
});

it('routes every runtime export through a neutral source entry', () => {
  const entries = Object.keys(manifest.exports)
    .filter((subpath) => subpath !== './package.json')
    .map((subpath) => (subpath === '.' ? 'index' : subpath.slice(2)));
  expect(Object.keys(runtimeEntries).sort()).toEqual(entries.sort());
  for (const [name, entry] of Object.entries(runtimeEntries)) {
    expect(entry).toBe(`src/exports/${name}.ts`);
    expect(existsSync(new URL(`../../${entry}`, import.meta.url))).toBe(true);
  }
});
