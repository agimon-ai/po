import { describe, expect, it } from 'vitest';

import { authorLineRange } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorTextView';
import {
  authorMessageContextItems,
  authorMessageContextPath,
  claimsAuthorMessageContext,
  matchAuthorCapture,
  parseAuthorMessageContext,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMessageContext';
import type { AuthorCaptureView } from '../../src/types/authorApi';

const block = (ids: string[], comments: string[]) =>
  [
    'Author document: docs/spec.md (canvas review)',
    'Mutation fences: {"expectedRevision":1}',
    ...ids.map((id, index) => `(${index + 1}) ${comments[index]} [line ${index + 1}]\nregionId: ${JSON.stringify(id)}`),
  ].join('\n');

const capture = (captureId: string, ids: string[], status: 'open' | 'addressed' = 'open'): AuthorCaptureView => ({
  captureId,
  path: 'docs/spec.md',
  receivedAt: 1,
  annotations: ids.map((regionId, index) => ({ regionId, ordinal: index + 1, comment: 'c', status })),
});

describe('Author message context cards', () => {
  it('parses document and regionId lines', () => {
    const parsed = parseAuthorMessageContext(block(['r1', 'r2'], ['Fix this.', 'Shorter.']));
    expect(parsed).toEqual([
      {
        path: 'docs/spec.md',
        alias: 'review',
        annotations: [
          { regionId: 'r1', ordinal: 1, comment: 'Fix this.' },
          { regionId: 'r2', ordinal: 2, comment: 'Shorter.' },
        ],
      },
    ]);
    expect(authorMessageContextPath(block(['r1'], ['x']))).toBe('docs/spec.md');
  });

  it('claims only bodies with sent annotations', () => {
    expect(claimsAuthorMessageContext(block(['r1'], ['x']))).toBe(true);
    expect(claimsAuthorMessageContext('Author document: docs/spec.md\nUnsent annotations (not yet submitted):')).toBe(
      false,
    );
    expect(claimsAuthorMessageContext('plain text')).toBe(false);
  });

  it('matches by path and exact region id set, ignoring order and supersets', () => {
    const parsed = parseAuthorMessageContext(block(['r1', 'r2'], ['a', 'b']))[0]!;
    expect(
      matchAuthorCapture(parsed, [capture('sup', ['r1', 'r2', 'r3']), capture('eq', ['r2', 'r1'])])?.captureId,
    ).toBe('eq');
    expect(matchAuthorCapture(parsed, [capture('sub', ['r1'])])).toBeUndefined();
    expect(matchAuthorCapture(parsed, [{ ...capture('other', ['r1', 'r2']), path: 'docs/other.md' }])).toBeUndefined();
  });

  it('keeps two captures of the same document apart in one body', () => {
    const body = `${block(['r1', 'r2'], ['a', 'b'])}\n\n${block(['r9'], ['c'])}`;
    const items = authorMessageContextItems(body, [
      capture('first', ['r1', 'r2'], 'addressed'),
      capture('second', ['r9']),
    ]);
    expect(items.map((item) => [item.path, item.annotations.length, item.capture?.captureId])).toEqual([
      ['docs/spec.md', 2, 'first'],
      ['docs/spec.md', 1, 'second'],
    ]);
  });

  it('falls back to no match when the ledger has nothing', () => {
    expect(authorMessageContextItems(block(['r1'], ['a']), [])[0]?.capture).toBeUndefined();
  });
});

describe('Author line reveal', () => {
  it('finds the range of a 1-based line and column', () => {
    expect(authorLineRange('one\ntwo\nthree', 2)).toEqual({ from: 4, to: 7 });
    expect(authorLineRange('one\ntwo', 2, 2)).toEqual({ from: 5, to: 7 });
    expect(authorLineRange('one', 3)).toBeUndefined();
    expect(authorLineRange('one', 0)).toBeUndefined();
  });
});
