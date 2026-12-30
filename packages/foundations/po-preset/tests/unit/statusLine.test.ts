import { describe, expect, it } from 'vitest';

import { statusText } from '../../src/services/statusLine';

describe('status line', () => {
  it('omits the profile segment when none is selected', () => {
    expect(statusText('copilot', ['default'])).toBe('[copilot]:default');
    expect(statusText('copilot', ['default'], 'reviewer')).toBe('*reviewer*:[copilot]:default');
    expect(statusText('copilot', [])).toBe('[copilot]');
  });
});
