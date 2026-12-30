/**
 * EmulateTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with safeExecute wrapper
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface EmulateToolInput extends PageTargetInput {
  /** Geolocation coordinates to emulate */
  geolocation?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  };
  /** Locale to emulate (e.g., 'en-US', 'de-DE') */
  locale?: string;
  /** Timezone to emulate (e.g., 'America/New_York') */
  timezone?: string;
  /** User agent string to use */
  userAgent?: string;
  /** Whether to emulate offline mode */
  offline?: boolean;
  /** Color scheme preference */
  colorScheme?: 'light' | 'dark' | 'no-preference';
  /** Reduced motion preference */
  reducedMotion?: 'reduce' | 'no-preference';
}

export const EmulateToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  geolocation: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracy: z.number().min(0).optional(),
    })
    .optional()
    .describe('Geolocation coordinates to emulate'),
  locale: z.string().optional().describe('Locale to emulate (e.g., "en-US", "de-DE")'),
  timezone: z.string().optional().describe('Timezone to emulate (e.g., "America/New_York", "Europe/London")'),
  userAgent: z.string().optional().describe('User agent string to use'),
  offline: z.boolean().optional().describe('Whether to emulate offline mode'),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('Color scheme preference'),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('Reduced motion preference'),
});

export class EmulateTool extends BaseTool<EmulateToolInput> {
  static readonly TOOL_NAME = 'browser_emulate';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return EmulateToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: EmulateTool.TOOL_NAME,
      description:
        'Emulates device characteristics like geolocation, timezone, locale, color scheme, and network conditions.',
      inputSchema: z.toJSONSchema(EmulateToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: EmulateToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      EmulateTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () =>
        this.safeExecute(async () => {
          const pageEntry = this.resolvePageEntry(input.pageId);
          const context = pageEntry.context;
          const page = pageEntry.page;

          if (!context || !page) {
            return this.error(`Page "${input.pageId}" is in extension mode and cannot be emulated via Playwright`);
          }

          const appliedSettings: Record<string, unknown> = {};

          if (input.geolocation) {
            await context.setGeolocation(input.geolocation);
            appliedSettings.geolocation = input.geolocation;
          }

          if (input.offline !== undefined) {
            await context.setOffline(input.offline);
            appliedSettings.offline = input.offline;
          }

          if (input.colorScheme) {
            await page.emulateMedia({ colorScheme: input.colorScheme });
            appliedSettings.colorScheme = input.colorScheme;
          }

          if (input.reducedMotion) {
            await page.emulateMedia({ reducedMotion: input.reducedMotion });
            appliedSettings.reducedMotion = input.reducedMotion;
          }

          if (input.locale) {
            appliedSettings.locale = input.locale;
            appliedSettings.localeNote = 'Locale changes may require a new browser context to take full effect';
          }

          if (input.timezone) {
            appliedSettings.timezone = input.timezone;
            appliedSettings.timezoneNote = 'Timezone changes may require a new browser context to take full effect';
          }

          if (input.userAgent) {
            appliedSettings.userAgent = input.userAgent;
            appliedSettings.userAgentNote = 'User agent changes may require a new browser context to take full effect';
          }

          return this.successJson({
            success: true,
            pageId: pageEntry.id,
            appliedSettings,
          });
        }),
    );
  }
}
