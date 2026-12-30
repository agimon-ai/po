import { Effect } from 'effect';
import { Type } from 'typebox';
import { expect, it } from 'vitest';

import { makeWorkspaceEngine } from '../../../src/services/workspaceEngine';

it('formats only the current selection and schema, including after revocation', () => {
  const shared = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  expect(shared).not.toBe(other);
  const schemas = new Map([['read', Type.Object({ privateField: Type.String() })]]);
  const first = shared.filesDeclarations(['read', 'write'], schemas);
  expect(first).toContain('privateField: string');
  expect(first).toContain('write(input');
  for (const engine of [shared, other]) {
    const restricted = engine.filesDeclarations(
      ['read'],
      new Map([['read', Type.Object({ publicField: Type.Number() })]]),
    );
    expect(restricted).toContain('publicField: number');
    expect(restricted).not.toMatch(/privateField|write\(input/);
  }
  expect(shared.filesDeclarations(['read', 'write'], schemas)).toBe(first);
});
