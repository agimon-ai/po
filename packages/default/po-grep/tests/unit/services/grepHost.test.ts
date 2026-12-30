import * as pi from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import { defaultGrepOutput as nodeHost } from '../../../src/services/grepHost';
import { defaultGrepOutput as edgeHost } from '../../../src/services/grepHost/index.edge';

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
const SAMPLES = [
  '',
  'one',
  'one\ntwo\n',
  lines(2500),
  `${'y'.repeat(99)}\n`.repeat(1000),
  'z'.repeat(pi.DEFAULT_MAX_BYTES + 1),
];
const OPTIONS = [undefined, { maxLines: 3 }, { maxBytes: 10 }, { maxLines: 1, maxBytes: 1 }];

describe('grep host on Node', () => {
  it('shares the portable hashline truncation helpers and matches Pi limits', () => {
    expect(nodeHost.truncateHead).toBe(edgeHost.truncateHead);
    expect(nodeHost.truncateLine).toBe(edgeHost.truncateLine);
    expect(nodeHost.formatSize).toBe(edgeHost.formatSize);
    expect(nodeHost.maxBytes).toBe(pi.DEFAULT_MAX_BYTES);
  });
});

describe('grep host on the edge', () => {
  it('has the same limits and names as Node', () => {
    expect(Object.keys(edgeHost).sort()).toEqual(Object.keys(nodeHost).sort());
    expect(edgeHost.maxBytes).toBe(nodeHost.maxBytes);
  });

  it.each(SAMPLES.flatMap((sample) => OPTIONS.map((options) => [sample, options] as const)))(
    'cuts head truncation like Pi (%#)',
    (sample, options) => {
      const actual = edgeHost.truncateHead(sample, options);
      const expected = pi.truncateHead(sample, options);
      expect(actual.content).toBe(expected.content);
      expect(actual.truncated).toBe(expected.truncated);
      expect(actual.truncatedBy).toBe(expected.truncatedBy);
      expect(actual.outputLines).toBe(expected.outputLines);
    },
  );

  it.each(['', 'short', 'x'.repeat(500), 'x'.repeat(501), 'é'.repeat(600)])('cuts a line like Pi (%#)', (line) => {
    expect(edgeHost.truncateLine(line)).toEqual(pi.truncateLine(line));
  });

  it.each([0, 1, 1023, 1024, 51_200, 1024 * 1024, 5 * 1024 * 1024])('formats %i bytes like Pi', (bytes) => {
    expect(edgeHost.formatSize(bytes)).toBe(pi.formatSize(bytes));
  });
});
