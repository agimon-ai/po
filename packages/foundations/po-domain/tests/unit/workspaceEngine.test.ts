import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { makeWorkspaceEngine } from '../../src/services/workspaceEngine';

it('shares only immutable name indexes for matching inputs within a workspace', () => {
  const a = Effect.runSync(makeWorkspaceEngine),
    b = Effect.runSync(makeWorkspaceEngine);
  const manifest = {
    plugins: { roots: [], marketplaces: [], entries: {}, diagnostics: [] },
    domains: {},
    aliases: { two: [], one: [] },
  };
  const names = a.names(manifest);
  expect(names).toEqual(['one', 'two']);
  expect(Object.isFrozen(names)).toBe(true);
  expect(a.names({ ...manifest, aliases: { two: ['private'], one: [] } })).toBe(names);
  expect(b.names(manifest)).not.toBe(names);
  expect(a.names({ ...manifest, aliases: { other: [] } })).toEqual(['other']);
  expect(a.names(manifest)).toEqual(names);
});
it('keeps selection replies and validation errors local to each call', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  expect(() => engine.domainSelectionReply('{}')).toThrow();
  expect(() => engine.normalizeDomainNames(['!'])).toThrow();
  expect(engine.normalizeDomainNames(engine.splitDomains('a,a, b'))).toEqual(['a', 'b']);
  expect(engine.domainSelectionReply('{"kind":"po-domains-selection","version":1,"domains":["c"]}')).toEqual(['c']);
});
