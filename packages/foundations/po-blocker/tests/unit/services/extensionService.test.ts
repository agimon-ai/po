import { describe, expect, it } from 'vitest';

import { DefaultBlockerExtensionService } from '../../../src/services/extensionService';

describe('DefaultBlockerExtensionService', () => {
  it('returns the command result without depending on a host API', async () => {
    const service = new DefaultBlockerExtensionService();

    await expect(service.execute()).resolves.toEqual({ message: 'Show operational blockers', level: 'info' });
  });
});
