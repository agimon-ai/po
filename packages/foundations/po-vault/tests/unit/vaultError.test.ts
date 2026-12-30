import { describe, expect, it } from 'vitest';

import { VaultError } from '../../src/exports/index';

describe('VaultError', () => {
  it('preserves Effect tagged error identity, code, fixed message, and instanceof', () => {
    const err = new VaultError({ code: 'locked' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(VaultError);
    expect(err._tag).toBe('VaultError');
    expect(err.name).toBe('VaultError');
    expect(err.code).toBe('locked');
    expect(err.message).toBe('The vault is locked.');
  });
});
