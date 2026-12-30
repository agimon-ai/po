import { describe, expect, it } from 'vitest';

import { applyJsonPatch, diffJson, type JsonValue } from '../src/exports';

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
