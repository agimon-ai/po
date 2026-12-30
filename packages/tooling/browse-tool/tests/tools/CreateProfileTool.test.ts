import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IProfileService } from '../../src/services/ProfileService.js';
import { CreateProfileTool } from '../../src/tools/CreateProfileTool.js';

describe('CreateProfileTool', () => {
  let profileService: IProfileService;
  let tool: CreateProfileTool;

  beforeEach(() => {
    profileService = {
      create: vi.fn().mockResolvedValue({ name: 'demo', browserType: 'chromium' }),
    } as unknown as IProfileService;
    tool = new CreateProfileTool(profileService);
  });

  it('should create a new profile', async () => {
    const result = await tool.execute({ name: 'demo' });

    expect(result.isError).toBeFalsy();
    expect(profileService.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'demo', browserType: 'chromium' }),
    );
  });
});
