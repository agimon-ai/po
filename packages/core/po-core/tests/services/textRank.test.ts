import { describe, expect, it } from 'vitest';

import { rankTerms, rankText } from '../../src/services/textRank';

const candidates = [
  { id: 'browser.screenshot', name: 'browser screenshot', doc: 'Capture the page as an image' },
  { id: 'browser.open', name: 'browser open', doc: 'Open a page', summary: 'Drive real web pages' },
  { id: 'ios.screenshot', name: 'ios screenshot', doc: 'Capture the simulator screen' },
];

describe('rankText', () => {
  it('splits camelCase, drops stopwords and a trailing plural s', () => {
    expect(rankTerms('Take the getPageScreenshots, please')).toEqual(['take', 'get', 'page', 'screenshot']);
  });

  it('ranks by weighted term matches and needs half the terms', () => {
    expect(rankText('take a screenshot of the page', candidates).map(({ id }) => id)).toEqual(['browser.screenshot']);
    expect(rankText('web pages', candidates).map(({ id }) => id)).toEqual(['browser.open', 'browser.screenshot']);
  });

  it('puts an exact id first, keeps input order on ties, and abstains on stopwords or no match', () => {
    expect(rankText('ios.screenshot', candidates)[0]?.id).toBe('ios.screenshot');
    expect(rankText('screenshot', candidates).map(({ id }) => id)).toEqual(['browser.screenshot', 'ios.screenshot']);
    expect(rankText('the of a', candidates)).toEqual([]);
    expect(rankText('deploy kubernetes', candidates)).toEqual([]);
  });
});
