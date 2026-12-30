import { describe, expect, it } from 'vitest';

import { CODEX_PROVIDER_ID, isPoFeatureAuthError, PoFeatureAuthError } from '../src/exports';

describe('@agimon-ai/po-provider error identity', () => {
  it('preserves PoFeatureAuthError identity, guard, fields, and JSON shape', () => {
    const err = new PoFeatureAuthError({
      message: 'Sign in required.',
      authFailure: {
        kind: 'missing_scope',
        providerId: CODEX_PROVIDER_ID,
        missingScopes: ['api.connectors.read'],
      },
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PoFeatureAuthError);
    expect(isPoFeatureAuthError(err)).toBe(true);
    expect(err._tag).toBe('PoFeatureAuthError');
    expect(err.name).toBe('PoFeatureAuthError');
    expect(err.message).toBe('Sign in required.');
    expect(err.authFailure).toEqual({
      kind: 'missing_scope',
      providerId: CODEX_PROVIDER_ID,
      missingScopes: ['api.connectors.read'],
    });
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'PoFeatureAuthError',
      message: 'Sign in required.',
      authFailure: {
        kind: 'missing_scope',
        providerId: CODEX_PROVIDER_ID,
        missingScopes: ['api.connectors.read'],
      },
    });
  });
});
