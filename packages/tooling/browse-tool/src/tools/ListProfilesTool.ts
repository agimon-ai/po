/**
 * ListProfilesTool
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

import type { IProfileService } from '../services/ProfileService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export type ListProfilesToolInput = Record<string, never>;

export const ListProfilesToolInputSchema = z.object({});

export class ListProfilesTool implements Tool<ListProfilesToolInput> {
  static readonly TOOL_NAME = 'browser_list_profiles';

  constructor(private readonly profileService: IProfileService) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ListProfilesToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListProfilesTool.TOOL_NAME,
      description: 'Lists all available browser profiles with their settings, browser type, viewport, and timestamps.',
      inputSchema: z.toJSONSchema(ListProfilesToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(): Promise<CallToolResult> {
    try {
      const profiles = await this.profileService.list();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                profileCount: profiles.length,
                profiles: profiles.map((p) => ({
                  name: p.name,
                  browserType: p.browserType,
                  viewport: p.viewport ?? null,
                  userAgent: p.userAgent ?? null,
                  locale: p.locale ?? null,
                  timezone: p.timezone ?? null,
                  colorScheme: p.colorScheme ?? null,
                  createdAt: p.createdAt,
                  updatedAt: p.updatedAt,
                  lastUsedAt: p.lastUsedAt ?? null,
                })),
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
