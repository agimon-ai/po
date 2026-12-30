import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { makeWorkspaceEngine } from '../../src/services/workspaceEngine';
it('isolates opposing inputs within and across workspaces', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  expect(other).not.toBe(engine);
  const probe = (instance: typeof engine, url: string) => instance.supportsProbe('secrets', 'TOKEN', 'verify', url);
  expect(probe(engine, 'https://example.org')).toBe(true);
  expect(probe(engine, 'https://example.org/path')).toBe(false);
  expect(probe(other, 'http://example.org')).toBe(false);
  expect(probe(engine, 'https://example.org')).toBe(true);
});
