import { describe, expect, it } from 'vitest';

import { BROWSER_ACCESS, browserMemberEffect } from '../../../src/services/browserNamespace/access';

describe('browser namespace access', () => {
  it('defaults to write and reads only for inspection members', () => {
    expect(BROWSER_ACCESS.effect).toBe('write');
    for (const member of [
      'snapshot',
      'screenshot',
      'listPages',
      'getNetworkRequest',
      'inspectElement',
      'page.textContent',
    ])
      expect(browserMemberEffect(member)).toBe('read');
    for (const member of [
      'navigate',
      'click',
      'fill',
      'type',
      'evaluate',
      'launch',
      'closePage',
      'page.goto',
      'unknown',
    ])
      expect(browserMemberEffect(member)).toBe('write');
    expect(BROWSER_ACCESS.resolve('listPages')).toEqual({ effect: 'read' });
  });
});
