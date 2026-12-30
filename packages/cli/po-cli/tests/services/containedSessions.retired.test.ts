import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { containedCreateSessionMethod } from '../../src/builders/server/containedSessions';

describe('contained session selection retired keys', () => {
  it('rejects selection.majorMode and keeps selection.preset', () => {
    const request = (selection: Record<string, unknown>) => ({ cwd: '/w', name: 'n', selection });

    expect(Value.Check(containedCreateSessionMethod.input, request({ preset: 'copilot' }))).toBe(true);
    expect(Value.Check(containedCreateSessionMethod.input, request({ majorMode: 'copilot' }))).toBe(false);
    expect(
      [...Value.Errors(containedCreateSessionMethod.input, request({ majorMode: 'copilot' }))][0]?.instancePath,
    ).toBe('/selection/majorMode');
  });

  it('rejects selection.minorModes and keeps selection.modes', () => {
    const request = (selection: Record<string, unknown>) => ({ cwd: '/w', name: 'n', selection });

    expect(Value.Check(containedCreateSessionMethod.input, request({ modes: ['plan'] }))).toBe(true);
    expect(Value.Check(containedCreateSessionMethod.input, request({ minorModes: ['plan'] }))).toBe(false);
  });
});
