/**
 * UploadFileTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation for element location
 * - JSON Schema validation for inputs
 * - Session-based page resolution with optional pageId override
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { DEFAULT_ACTION_TIMEOUT_MS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import {
  type ElementSelector,
  ElementSelectorSchema,
  type IElementLocatorService,
} from '../services/ElementLocatorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface UploadFileToolInput extends ElementSelector, PageTargetInput {
  /** File path(s) to upload */
  files: string | string[];
  /** Timeout in milliseconds */
  timeout?: number;
}

export const UploadFileToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  files: z.union([z.string(), z.array(z.string())]).describe('File path(s) to upload'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class UploadFileTool extends BaseTool<UploadFileToolInput> {
  static readonly TOOL_NAME = 'browser_upload_file';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return UploadFileToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: UploadFileTool.TOOL_NAME,
      description: 'Uploads file(s) to a file input element.',
      inputSchema: z.toJSONSchema(UploadFileToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: UploadFileToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      UploadFileTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const locator = await this.elementLocator.locate(page, input);
        await locator.setInputFiles(input.files, { timeout: input.timeout });

        const fileCount = Array.isArray(input.files) ? input.files.length : 1;
        return this.success(`Uploaded ${fileCount} file(s) successfully`);
      },
    );
  }
}
