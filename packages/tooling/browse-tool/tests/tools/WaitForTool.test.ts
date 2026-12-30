import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { WaitForTool } from '../../src/tools/WaitForTool';

describe('WaitForTool', () => {
  let toolExecutor: Partial<ToolExecutor>;
  let tool: WaitForTool;

  beforeEach(() => {
    vi.clearAllMocks();

    toolExecutor = {
      execute: vi.fn(),
    };

    tool = new WaitForTool({} as IPageRegistry, {} as IBrowserService, toolExecutor as ToolExecutor);
  });

  it('does not infer element waits from the default elementState alone', async () => {
    const result = await tool.execute({ pageId: 'page-1' });

    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('Unable to infer wait type');
    expect(toolExecutor.execute).not.toHaveBeenCalled();
  });

  it('rejects element waits without a selector before dispatching to the browser', async () => {
    const result = await tool.execute({ pageId: 'page-1', type: 'element' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toBe('selector is required for element wait');
    expect(toolExecutor.execute).not.toHaveBeenCalled();
  });
});
