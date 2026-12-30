import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ICodeSnippetService } from '../../src/services/CodeSnippetService.js';
import { ListSnippetsTool } from '../../src/tools/ListSnippetsTool.js';

describe('ListSnippetsTool', () => {
  let mockSnippetService: ICodeSnippetService;
  let tool: ListSnippetsTool;

  beforeEach(() => {
    mockSnippetService = {
      getDirectory: vi.fn().mockReturnValue('/tmp/snippets'),
      listSnippets: vi.fn().mockResolvedValue([
        {
          name: 'Example Snippet',
          description: 'Saved example',
          snippetPath: 'example-snippet.ts',
        },
      ]),
      loadSnippet: vi.fn(),
      saveSnippet: vi.fn(),
    };

    tool = new ListSnippetsTool(mockSnippetService);
  });

  it('lists saved snippets', async () => {
    const result = await tool.execute();

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(payload.snippetCount).toBe(1);
    expect(payload.snippets[0].snippetPath).toBe('example-snippet.ts');
  });
});
