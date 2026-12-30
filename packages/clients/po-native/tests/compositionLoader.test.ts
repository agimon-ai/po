import { NATIVE_COMPOSITION_MAX_BYTES } from '@agimon-ai/po-web-security/browser';
import { describe, expect, it } from 'vitest';

import { evaluateComposition } from '../src/services/compositionLoader';

describe('trusted CJS loader', () => {
  it('returns exports and preserves host module identity', () => {
    const react = {};
    expect(evaluateComposition('module.exports = require("react")', { react })).toBe(react);
    expect(evaluateComposition('exports.answer = 42', {})).toEqual({ answer: 42 });
  });

  it('rejects unknown and prototype imports', () => {
    for (const id of ['node:fs', 'react-native/private', 'toString', '__proto__']) {
      expect(() => evaluateComposition(`require(${JSON.stringify(id)})`, {})).toThrow('Unsupported');
    }
    expect(() => evaluateComposition('require(null)', {})).toThrow('Unsupported');
  });

  it('propagates evaluation failures without retrying', () => {
    expect(() => evaluateComposition('throw new Error("failed start")', {})).toThrow('failed start');
    expect(() => evaluateComposition('invalid javascript !', {})).toThrow(SyntaxError);
  });

  it('bounds source size', () => {
    expect(() => evaluateComposition('', {})).toThrow('size limit');
    expect(() => evaluateComposition(' '.repeat(NATIVE_COMPOSITION_MAX_BYTES + 1), {})).toThrow('size limit');
    // The limit counts UTF-8 bytes, matching the native signing profile.
    expect(() => evaluateComposition('é'.repeat(NATIVE_COMPOSITION_MAX_BYTES / 2 + 1), {})).toThrow('size limit');
    expect(evaluateComposition(`${' '.repeat(NATIVE_COMPOSITION_MAX_BYTES - 16)}exports.ok=1`, {})).toEqual({ ok: 1 });
  });
});
