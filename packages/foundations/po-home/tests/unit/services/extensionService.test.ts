import { describe, expect, it } from 'vitest';

import { DefaultHomeExtensionService } from '../../../src/services/extensionService';

describe('DefaultHomeExtensionService', () => {
  it('returns the command result without depending on a host API', async () => {
    const service = new DefaultHomeExtensionService();

    await expect(service.execute()).resolves.toEqual({ message: 'Show Home tabs', level: 'info' });
  });
});
