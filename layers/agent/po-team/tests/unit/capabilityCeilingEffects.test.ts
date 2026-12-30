import { describe, expect, it } from 'vitest';

import {
  decodeSubagentCapabilityCeiling,
  encodeSubagentCapabilityCeiling,
  intersectSubagentCapabilityCeilings,
  parseSubagentCapabilityCeiling,
  SUBAGENT_CAPABILITY_CEILING_VERSION,
  SubagentCapabilityPolicyStore,
} from '../../src/schemas/team/capabilityCeiling';

const version = SUBAGENT_CAPABILITY_CEILING_VERSION;

describe('capability ceiling effects', () => {
  it('preserves registered effects in canonical order', () => {
    const store = new SubagentCapabilityPolicyStore();
    store.register({ owner: 'po-plan', effects: ['session', 'read'] }, 'g1');
    expect(store.resolve()).toEqual({
      version,
      denyExtensions: false,
      effects: ['read', 'session'],
      sources: ['po-plan'],
    });
  });

  it('intersects effects and leaves them unrestricted when no policy sets them', () => {
    const store = new SubagentCapabilityPolicyStore();
    store.register({ owner: 'a', effects: ['read', 'write'] }, 'g1');
    store.register({ owner: 'b', effects: ['read', 'session'] }, 'g1');
    store.register({ owner: 'c', allowMcpTools: true }, 'g1');
    expect(store.resolve()?.effects).toEqual(['read']);
    const open = intersectSubagentCapabilityCeilings({ version, denyExtensions: false, sources: ['x'] });
    expect(open).not.toHaveProperty('effects');
    const none = intersectSubagentCapabilityCeilings(
      { version, denyExtensions: false, effects: ['write'], sources: [] },
      { version, denyExtensions: false, effects: ['read'], sources: [] },
    );
    expect(none?.effects).toEqual([]);
  });

  it('validates effects and round-trips them through the child codec', () => {
    expect(() =>
      parseSubagentCapabilityCeiling({ version, denyExtensions: false, effects: ['delete'], sources: [] }),
    ).toThrow('Invalid capability ceiling effects');
    expect(() =>
      parseSubagentCapabilityCeiling({ version, denyExtensions: false, effects: 'read', sources: [] }),
    ).toThrow('Invalid capability ceiling effects');
    const parsed = parseSubagentCapabilityCeiling({ version, effects: ['write', 'read'], sources: ['p'] });
    expect(parsed.effects).toEqual(['read', 'write']);
    expect(decodeSubagentCapabilityCeiling(encodeSubagentCapabilityCeiling(parsed))).toEqual(parsed);
  });
});
