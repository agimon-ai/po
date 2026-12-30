import { describe, expect, it } from 'vitest';

import { planArtifactTitle } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/planArtifacts';

describe('planArtifactTitle', () => {
  it('drops the timestamp and extension and capitalizes', () => {
    expect(planArtifactTitle('artifacts-grouped-by-plugin-1792656000000.md')).toBe('Artifacts grouped by plugin');
    expect(planArtifactTitle('plan.md')).toBe('Plan');
  });
});
