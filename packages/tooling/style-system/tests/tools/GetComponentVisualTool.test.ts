/**
 * GetComponentVisualTool Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with a mocked GetUiComponentService
 * - Assert the MCP error surface, not the service internals
 */

import { describe, expect, it, vi } from 'vitest';
import { GetComponentVisualTool } from '../../src/tools/GetComponentVisualTool';
import type { GetUiComponentService } from '../../src/services';

describe('GetComponentVisualTool', () => {
  it('surfaces a story-name mismatch to MCP clients with the available-stories list intact', async () => {
    const message =
      'Story "SeriesBreak" not found for component "Components/TestCard". Available stories: Series Break, Playground. Story names must match exactly.';
    const service = {
      getComponent: vi.fn(async () => {
        throw new Error(message);
      }),
    } as unknown as GetUiComponentService;
    const tool = new GetComponentVisualTool(service);

    const result = await tool.execute({
      componentName: 'TestCard',
      appPath: 'apps/test-app',
      storyName: 'SeriesBreak',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: `Error: ${message}` });
  });
});
