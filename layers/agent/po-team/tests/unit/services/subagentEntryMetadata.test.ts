import { describe, expect, it } from 'vitest';

import { parseRunIdentity } from '../../../src/services/nativeRunCoordinator';
import { buildCompletionDetails } from '../../../src/services/notify';

describe('subagent launch provenance', () => {
  it('stores and restores the launch modes and Plan flavor with a run', () => {
    expect(
      parseRunIdentity({ identity: 'worker-1', inline: false, originModes: ['plan', 'help'], planFlavor: 'debug' }),
    ).toMatchObject({ identity: 'worker-1', originModes: ['plan', 'help'], planFlavor: 'debug' });
    expect(parseRunIdentity({ identity: 'worker-1', originModes: [1] })).not.toHaveProperty('originModes');
  });

  it('carries provenance onto completion details for tagging', () => {
    expect(
      buildCompletionDetails({
        runId: 'r1',
        agent: 'worker',
        success: true,
        summary: 'done',
        originModes: ['plan'],
        planFlavor: 'normal',
      }),
    ).toMatchObject({ runId: 'r1', originModes: ['plan'], planFlavor: 'normal' });
    expect(buildCompletionDetails({ runId: 'r2', agent: 'worker', success: true })).not.toHaveProperty('originModes');
  });
});
