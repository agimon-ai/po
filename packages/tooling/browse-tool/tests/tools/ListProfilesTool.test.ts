/**
 * ListProfilesTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserProfile, IProfileService } from '../../src/services/ProfileService';
import { ListProfilesTool } from '../../src/tools/ListProfilesTool';

function createMockProfiles(): BrowserProfile[] {
  return [
    {
      name: 'default',
      browserType: 'chromium',
      viewport: { width: 1920, height: 1080 },
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
    {
      name: 'mobile',
      browserType: 'webkit',
      viewport: { width: 375, height: 812 },
      userAgent: 'Mobile Safari',
      createdAt: '2024-01-02T00:00:00.000Z',
      updatedAt: '2024-01-02T00:00:00.000Z',
    },
  ];
}

describe('ListProfilesTool', () => {
  let mockProfileService: IProfileService;
  let tool: ListProfilesTool;

  beforeEach(() => {
    mockProfileService = {
      list: vi.fn().mockResolvedValue(createMockProfiles()),
    } as unknown as IProfileService;

    tool = new ListProfilesTool(mockProfileService);
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_list_profiles');
    expect(definition.description).toContain('Lists all available browser profiles');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully and return profiles', async () => {
    const result = await tool.execute();

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.profileCount).toBe(2);
    expect(data.profiles).toHaveLength(2);
    expect(data.profiles[0].name).toBe('default');
    expect(data.profiles[1].name).toBe('mobile');
  });

  it('should return empty array when no profiles exist', async () => {
    mockProfileService.list = vi.fn().mockResolvedValue([]);

    const result = await tool.execute();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.profileCount).toBe(0);
    expect(data.profiles).toHaveLength(0);
  });
});
