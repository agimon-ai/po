/**
 * DeleteProfileTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation for business logic
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with try/catch
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IProfileService } from '../services/ProfileService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export interface DeleteProfileToolInput {
  /** Name of the profile to delete */
  name: string;
}

export const DeleteProfileToolInputSchema = z.object({
  name: z.string().describe('Name of the profile to delete'),
});

export class DeleteProfileTool implements Tool<DeleteProfileToolInput> {
  static readonly TOOL_NAME = 'browser_delete_profile';

  constructor(
    private readonly profileService: IProfileService,
    private readonly browserService?: Pick<IBrowserService, 'getBrowserByProfile'>,
  ) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return DeleteProfileToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: DeleteProfileTool.TOOL_NAME,
      description: 'Deletes a browser profile and all its associated storage state data.',
      inputSchema: z.toJSONSchema(DeleteProfileToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: DeleteProfileToolInput): Promise<CallToolResult> {
    try {
      // The profile directory backs a running browser; deleting it would corrupt that session.
      if (this.browserService?.getBrowserByProfile(input.name)) {
        throw new Error('Cannot delete an active browser profile');
      }
      await this.profileService.delete(input.name);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                message: `Profile "${input.name}" deleted successfully`,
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
