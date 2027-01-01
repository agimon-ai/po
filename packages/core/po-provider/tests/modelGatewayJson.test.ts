import { describe, expect, it } from 'vitest';

import { applyJsonPatch, diffJson, jsonBytes, type JsonValue } from '../src/exports';

describe('model gateway JSON patches', () => {
  it('rebuild the next value from the previous one', () => {
    const previous: JsonValue = { text: 'Hel', items: [1, 2], gone: true };
    const next: JsonValue = { text: 'Hello', items: [1, 3, 4] };
    const patch = diffJson(previous, next);
    expect(patch).toBeDefined();
    expect(applyJsonPatch(structuredClone(previous), patch!)).toEqual(next);
    expect(diffJson(next, next)).toBeUndefined();
  });

  it('classifies a refused patch without changing the gateway error message', () => {
    expect(() => applyJsonPatch({}, JSON.parse('{"o":{"__proto__":{"s":1}}}'))).toThrow(
      expect.objectContaining({
        _tag: 'ModelGatewayPatchFailure',
        message: 'Model gateway patch names a reserved key.',
      }),
    );
  });
});

describe('gateway JSON size', () => {
  it('matches native UTF-8 for keys, escapes, multilingual text and unpaired surrogates', () => {
    const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('');
    for (const text of [
      controls,
      '"\\/\n',
      'Tiếng Việt 日本語 😀 العربية é\u2028',
      '\ud800x\udfff',
      '\ud800\ud800\udc00\udfff',
      'a'.repeat(65535) + '😀',
    ]) {
      const value = { [text]: [text, { content: text }] };
      expect(jsonBytes(value)).toBe(new TextEncoder().encode(JSON.stringify(value)).length);
    }
  });

  it('respects omissions, array holes, keyed toJSON, shared references and number conversion', () => {
    const shared = { toJSON: (key: string) => [key, undefined, -0, NaN, Infinity, 1e-7, 1e21] };
    const missing = [undefined, Symbol(), () => false];
    for (const value of [
      ...missing,
      shared,
      { a: undefined, b: shared, c: shared, d: Symbol(), e: false },
      Array(2).concat(missing, shared, null, true),
      Object(2),
      Object(false),
      Object('é'),
      new Date(0),
    ]) {
      expect(jsonBytes(value)).toBe(new TextEncoder().encode(JSON.stringify(value)).length);
    }
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(() => jsonBytes(cycle)).toThrow(TypeError);
    expect(() => jsonBytes({ bad: 1n })).toThrow(TypeError);
  });

  it('counts deep arrays without recursive traversal', () => {
    let nested: unknown = null;
    for (let i = 0; i < 20000; i++) nested = [nested];
    expect(jsonBytes(nested)).toBe(40004);
  });

  it('counts untrusted reserved keys, fake hooks and claimed sizes towards admission', () => {
    const request = JSON.parse('{"__proto__":{"constructor":"😀"},"toJSON":0,"bytes":1,"content":""}');
    request.content = '\ud800'.repeat(1000);
    expect(jsonBytes(request)).toBe(new TextEncoder().encode(JSON.stringify(request)).length);
    expect(jsonBytes(request)).toBeGreaterThan(6000);
  });
});
