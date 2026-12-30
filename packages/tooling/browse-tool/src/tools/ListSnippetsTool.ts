import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { ICodeSnippetService } from '../services/CodeSnippetService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export type ListSnippetsToolInput = Record<string, never>;

export const ListSnippetsToolInputSchema = z.object({});

export class ListSnippetsTool implements Tool<ListSnippetsToolInput> {
  static readonly TOOL_NAME = 'browser_list_snippets';

  constructor(private readonly snippetService: ICodeSnippetService) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ListSnippetsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListSnippetsTool.TOOL_NAME,
      description: 'Lists saved code snippets by name, description, and snippetPath for reuse with browser_run_code.',
      inputSchema: z.toJSONSchema(ListSnippetsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(): Promise<CallToolResult> {
    try {
      const snippets = await this.snippetService.listSnippets();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                snippetCount: snippets.length,
                snippets,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
