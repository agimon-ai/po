import { normalizeFederationOperations } from '@agimon-ai/po-mesh/federation';
import { expect, it } from 'vitest';

it('preserves current federation scopes and refuses the retired global scope', () => {
  const current = ['host', 'workspace', 'session'].map((scope) => ({ scope, names: ['list'] }));
  expect(normalizeFederationOperations(current)).toEqual(current);
  expect(() => normalizeFederationOperations([{ scope: 'global', names: ['list'] }])).toThrow(
    "The 'global' scope was renamed to 'host'. Update this client.",
  );
});
