/**
 * DeleteProfileTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IProfileService } from '../../src/services/ProfileService';
import { DeleteProfileTool } from '../../src/tools/DeleteProfileTool';

describe('DeleteProfileTool', () => {
  let mockProfileService: IProfileService;
  let tool: DeleteProfileTool;

  beforeEach(() => {
    mockProfileService = {
      delete: vi.fn().mockResolvedValue(undefined),
    } as unknown as IProfileService;

    tool = new DeleteProfileTool(mockProfileService);
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_delete_profile');
    expect(definition.description).toContain('Deletes a browser profile');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('name');
  });

  it('should execute successfully and delete profile', async () => {
    const result = await tool.execute({ name: 'test-profile' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.success).toBe(true);
    expect(data.message).toContain('deleted successfully');
    expect(mockProfileService.delete).toHaveBeenCalledWith('test-profile');
  });

  it('should handle profile not found error', async () => {
    mockProfileService.delete = vi.fn().mockRejectedValue(new Error('Profile "test-profile" not found'));

    const result = await tool.execute({ name: 'test-profile' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });

  it('refuses to delete a profile whose browser is running', async () => {
    const getBrowserByProfile = vi.fn().mockReturnValue({ id: 'browser-test-profile' });
    tool = new DeleteProfileTool(mockProfileService, { getBrowserByProfile });

    const result = await tool.execute({ name: 'test-profile' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('active browser profile');
    expect(mockProfileService.delete).not.toHaveBeenCalled();
  });
});
