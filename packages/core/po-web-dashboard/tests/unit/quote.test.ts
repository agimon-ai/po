import { describe, expect, it } from 'vitest';

import { formatQuotedDraft, quoteBlock } from '../../src/web/lib/quote';

describe('quote', () => {
  it('quotes each line and keeps blank lines as a bare marker', () => {
    expect(quoteBlock('one\r\n\ntwo ')).toBe('> one\n>\n> two');
    expect(quoteBlock('   ')).toBe('');
  });

  it('appends after a blank line and leaves room for an instruction', () => {
    expect(formatQuotedDraft('', 'hi')).toBe('> hi\n\n');
    expect(formatQuotedDraft('draft', 'hi')).toBe('draft\n\n> hi\n\n');
    expect(formatQuotedDraft('draft\n', 'hi')).toBe('draft\n\n> hi\n\n');
    expect(formatQuotedDraft('draft\n\n', 'hi')).toBe('draft\n\n> hi\n\n');
    expect(formatQuotedDraft('draft', ' ')).toBe('draft');
  });
});
