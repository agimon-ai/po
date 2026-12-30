import { describe, expect, it } from 'vitest';

import { StaleGeneratedError } from '../src/exports';

describe('@agimon-ai/po-build error identity', () => {
  it('preserves StaleGeneratedError identity, stale files, message, and JSON shape', () => {
    const err = new StaleGeneratedError({ stale: ['a.ts', 'b.ts'] });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StaleGeneratedError);
    expect(err._tag).toBe('StaleGeneratedError');
    expect(err.name).toBe('StaleGeneratedError');
    expect(err.stale).toEqual(['a.ts', 'b.ts']);
    expect(err.message).toBe("Stale generated files: a.ts, b.ts. Run the package's build to regenerate them.");
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'StaleGeneratedError',
      stale: ['a.ts', 'b.ts'],
    });
  });
});
