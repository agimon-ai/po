import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface StopRecordingToolInput extends PageTargetInput {
  /** Include base64 video payload in the result. Disabled by default. */
  includeBase64?: boolean;
}

export const StopRecordingToolInputSchema = z.object({
  pageId: z.string().describe('The page ID whose recording should be stopped.'),
  includeBase64: z.boolean().optional().describe('Whether to include the base64-encoded WebM payload in the response.'),
});

export class StopRecordingTool extends BaseTool<StopRecordingToolInput> {
  static readonly TOOL_NAME = 'browser_stop_recording';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return StopRecordingToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: StopRecordingTool.TOOL_NAME,
      description:
        'Stops an active extension/vm browser recording and returns the saved .webm path with optional base64 payload.',
      inputSchema: z.toJSONSchema(StopRecordingToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: StopRecordingToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      if (pageEntry.mode !== 'extension' && pageEntry.mode !== 'vm') {
        return this.error(`Page "${input.pageId}" is in "${pageEntry.mode}" mode and cannot use extension recording`);
      }

      const result = await this.browserService.stopPageRecording(pageEntry.browserId, pageEntry.id, {
        includeBase64: input.includeBase64,
      });

      return this.successJson({
        stopped: true,
        browserId: pageEntry.browserId,
        pageId: pageEntry.id,
        outputPath: result.outputPath,
        fileSizeBytes: result.fileSizeBytes,
        ...(result.videoBase64 ? { videoBase64: result.videoBase64 } : {}),
      });
    });
  }
}
