import { describe, expect, it } from 'vitest';

import { hostDisplayName } from '../../src/builders/server/hostDisplayName';

describe('hostDisplayName', () => {
  it('drops the local network suffix and keeps the computer name', () => {
    expect(hostDisplayName('Studio-Mac.local')).toBe('Studio-Mac');
    expect(hostDisplayName('desk.lan')).toBe('desk');
  });

  it('removes control characters and bounds the length', () => {
    expect(hostDisplayName('  bad\u0000name\u202e  ')).toBe('badname');
    expect(hostDisplayName('x'.repeat(100))).toHaveLength(64);
  });

  it('sends no name for an empty or placeholder hostname', () => {
    expect(hostDisplayName('')).toBeUndefined();
    expect(hostDisplayName('localhost')).toBeUndefined();
  });
});
