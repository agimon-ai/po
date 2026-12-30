import { describe, expect, it } from 'vitest';

import {
  checkNativeHostApiRange,
  HOST_SLOT_METADATA,
  HOST_SLOTS,
  NATIVE_HOST_API_VERSION,
  parseNativeHostApiRange,
  parseNativeHostApiVersion,
} from '../../src/exports/native';

describe('native host API SemVer contract', () => {
  it('publishes host API version 1.3.0', () => {
    expect(NATIVE_HOST_API_VERSION).toBe('1.3.0');
    expect(parseNativeHostApiVersion(NATIVE_HOST_API_VERSION)).toEqual({ major: 1, minor: 3, patch: 0 });
  });

  it('keeps earlier plugin ranges and distinguishes attention from blocking dialogs', () => {
    expect(checkNativeHostApiRange(NATIVE_HOST_API_VERSION, '>=1.1.0 <2.0.0')).toBe('compatible');
    expect(HOST_SLOTS.composerAttention).toBe('composer-attention');
    expect(HOST_SLOT_METADATA.composerAttention).toMatchObject({ scope: 'host', kind: 'component' });
    expect(HOST_SLOT_METADATA.dialogPrompt.kind).toBe('data');
  });

  it('parses lower-bounded and closed-open ranges strictly', () => {
    expect(parseNativeHostApiRange('>=1.0.0')).toEqual({
      raw: '>=1.0.0',
      min: { major: 1, minor: 0, patch: 0 },
    });
    expect(parseNativeHostApiRange('>=1.2.3 <2.0.0')).toEqual({
      raw: '>=1.2.3 <2.0.0',
      min: { major: 1, minor: 2, patch: 3 },
      max: { major: 2, minor: 0, patch: 0 },
    });
  });

  it.each([
    '',
    '1.0.0',
    '^1.0.0',
    '~1.0.0',
    '>=1.0',
    '>=01.0.0',
    '>=1.0.0-alpha.1',
    '>=1.0.0  <2.0.0',
    ' >=1.0.0',
    '>=1.0.0 <=2.0.0',
    '>=1.0.0 <1.0.0',
    '>=2.0.0 <1.0.0',
    '>=1.2.3 <1.2.2',
  ])('rejects malformed or empty range %j', (invalid) => {
    expect(() => parseNativeHostApiRange(invalid)).toThrow();
  });

  it('evaluates boundary cases directionally', () => {
    const range = '>=1.2.0 <2.0.0';
    expect(checkNativeHostApiRange('1.1.9', range)).toBe('app-too-old');
    expect(checkNativeHostApiRange('1.2.0', range)).toBe('compatible');
    expect(checkNativeHostApiRange('1.9.9', range)).toBe('compatible');
    expect(checkNativeHostApiRange('2.0.0', range)).toBe('plugin-too-old');
    expect(checkNativeHostApiRange('3.0.0', range)).toBe('plugin-too-old');

    expect(checkNativeHostApiRange('0.9.9', '>=1.0.0')).toBe('app-too-old');
    expect(checkNativeHostApiRange('1.0.0', '>=1.0.0')).toBe('compatible');
    expect(checkNativeHostApiRange('9.0.0', '>=1.0.0')).toBe('compatible');
  });

  it('rejects malformed host versions', () => {
    expect(() => checkNativeHostApiRange('1.0', '>=1.0.0')).toThrow();
    expect(() => checkNativeHostApiRange('v1.0.0', '>=1.0.0')).toThrow();
  });
});
