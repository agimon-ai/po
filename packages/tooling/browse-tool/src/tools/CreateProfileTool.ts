import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { BrowserProfile, IProfileService } from '../services/ProfileService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export interface CreateProfileToolInput {
  name: string;
  browserType?: BrowserProfile['browserType'];
  viewport?: BrowserProfile['viewport'];
  userAgent?: string;
  locale?: string;
  timezone?: string;
  colorScheme?: BrowserProfile['colorScheme'];
}

export const CreateProfileToolInputSchema = z.object({
  name: z.string().describe('Unique profile name'),
  browserType: z
    .enum(['chromium', 'firefox', 'webkit'])
    .optional()
    .default('chromium')
    .describe('Preferred browser type for the profile'),
  viewport: z
    .object({
      width: z.number(),
      height: z.number(),
    })
    .optional(),
  userAgent: z.string().optional(),
  locale: z.string().optional(),
  timezone: z.string().optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
});

export class CreateProfileTool implements Tool<CreateProfileToolInput> {
  static readonly TOOL_NAME = 'browser_create_profile';

  constructor(private readonly profileService: IProfileService) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return CreateProfileToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: CreateProfileTool.TOOL_NAME,
      description: 'Creates a browser profile for persistent browser settings and session reuse.',
      inputSchema: z.toJSONSchema(CreateProfileToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: CreateProfileToolInput): Promise<CallToolResult> {
    try {
      const profile = await this.profileService.create({
        name: input.name,
        browserType: input.browserType ?? 'chromium',
        viewport: input.viewport,
        userAgent: input.userAgent,
        locale: input.locale,
        timezone: input.timezone,
        colorScheme: input.colorScheme,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  }
}
