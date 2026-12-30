import { describe, expect, it } from 'vitest';

import { OwnedEnvironmentValue } from '../../../src/services/environment';

describe('owned namespace environment', () => {
  it('preserves existing one-owner namespace behavior', () => {
    const environment = { NAMESPACE: 'parent' };
    const owner = new OwnedEnvironmentValue('NAMESPACE', environment);
    owner.restore();
    expect(environment.NAMESPACE).toBe('parent');
    owner.set('child');
    owner.restore();
    owner.restore();
    expect(environment.NAMESPACE).toBe('parent');
    owner.set('child');
    environment.NAMESPACE = 'external';
    owner.restore();
    expect(environment.NAMESPACE).toBe('external');
  });
});
