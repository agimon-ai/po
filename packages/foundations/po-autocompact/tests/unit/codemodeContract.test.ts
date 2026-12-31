import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { expect, it } from 'vitest';

import { createAutocompactNamespace } from '../../src/services/autocompactNamespace';
import { createHistoryNamespace } from '../../src/services/historyNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Autocompact discovery contract', () => {
  const namespace = createAutocompactNamespace({} as never, run.sessionId, () => true);
  assertCodemodeContract({
    namespace,
    run,
    examples: `
      async function verifyAutocompact() {
        await autocompact.status();
        await autocompact.compact();
        await autocompact.compact({ prompt: 'Keep API details', context: { dropIds: ['10', '12:1'] } });
        await autocompact.compact({ context: { selectIds: ['5', '6:1'] } });
      }
    `,
  });
  expect(() =>
    assertCodemodeContract({
      namespace,
      run,
      examples: `async function badCompact() { await autocompact.compact({ cut: 3 }); }`,
    }),
  ).toThrow(/TS2353|cut/u);
  expect(() =>
    assertCodemodeContract({
      namespace,
      run,
      examples: `async function bothModes() { await autocompact.compact({ context: { dropIds: ['1'], selectIds: ['2'] } }); }`,
    }),
  ).toThrow(/TS2322|TS2353|dropIds|selectIds/u);
});

it('checks the History discovery contract with canonical examples and negative drift checks', () => {
  const namespace = createHistoryNamespace(run as never);
  assertCodemodeContract({
    namespace,
    run,
    examples: `
      async function verifyHistory() {
        await history.search({ query: 'plan', tags: ['subagent:journal'], order: 'oldest', limit: 20 });
        await history.read({ entryId: 1, lineOffset: 1, lineLimit: 200 });
        await history.subagents({ scope: 'compacted', tags: ['subagent:result'], order: 'newest', limit: 10 });
        await history.tags({ limit: 50 });
      }
    `,
  });

  // Negative checks: non-canonical aliases must fail TS 7 compile-time contract checks
  expect(() =>
    assertCodemodeContract({
      namespace,
      run,
      examples: `async function badOrder() { await history.search({ order: 'asc' }); }`,
    }),
  ).toThrow(/TS2322|oldest|newest/u);

  expect(() =>
    assertCodemodeContract({
      namespace,
      run,
      examples: `async function badTag() { await history.search({ tag: 'subagent:journal' }); }`,
    }),
  ).toThrow(/TS2353|tag/u);

  expect(() =>
    assertCodemodeContract({
      namespace,
      run,
      examples: `async function badLimit() { await history.read({ entryId: 1, limit: 200 }); }`,
    }),
  ).toThrow(/TS2353|limit/u);
}, 30000);
