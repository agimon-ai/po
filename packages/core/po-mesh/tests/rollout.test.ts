import { describe, expect, it } from 'vitest';

import { MESH_FEATURES, meshRolloutEnabled, negotiateMeshOperation } from '../src/exports/index';

describe('mesh rollout', () => {
  it.each(MESH_FEATURES)('defaults off and independently reverses %s', (feature) => {
    expect(meshRolloutEnabled(undefined, feature)).toBe(false);
    const flags = { [feature]: true };
    for (const other of MESH_FEATURES) {
      expect(meshRolloutEnabled(flags, other)).toBe(other === feature);
    }
    flags[feature] = false;
    expect(meshRolloutEnabled(flags, feature)).toBe(false);
  });

  it('requires explicit boolean opt-in', () => {
    expect(meshRolloutEnabled(Object.create({ crossPersonExecution: true }), 'crossPersonExecution')).toBe(false);
    expect(meshRolloutEnabled(JSON.parse('{"crossPersonExecution":"true"}'), 'crossPersonExecution')).toBe(false);
  });
});

describe('remote operation negotiation', () => {
  const supported = new Map([
    ['read', 1],
    ['start', 2],
  ]);

  it('matches versions per operation', () => {
    expect(negotiateMeshOperation(supported, 'read', 1)).toEqual({ ok: true, version: 1 });
    expect(negotiateMeshOperation(supported, 'start', 2)).toEqual({ ok: true, version: 2 });
  });

  it.each([
    ['unknown', 1],
    ['start', undefined],
    ['start', '2'],
    ['start', 1],
    ['read', 2],
  ] as const)('rejects %s at version %s without fallback', (operation, version) => {
    expect(negotiateMeshOperation(supported, operation, version)).toEqual({ ok: false, error: 'unsupported' });
  });
});
