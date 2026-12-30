import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import { assertPageCaptureAllowed, getRuntimeSuppressionId } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface StartRecordingToolInput extends PageTargetInput {
  /** Optional output path for the recording artifact. Defaults to a temp file if omitted. */
  path?: string;
}

export const StartRecordingToolInputSchema = z.object({
  pageId: z.string().describe('The page ID to record.'),
  path: z
    .string()
    .optional()
    .describe(
      'Optional absolute output path for the .webm file. If omitted, browse-tool creates a temporary recording path.',
    ),
});

export class StartRecordingTool extends BaseTool<StartRecordingToolInput> {
  static readonly TOOL_NAME = 'browser_start_recording';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly paths: Pick<Path.Path, 'isAbsolute' | 'extname'>,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return StartRecordingToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: StartRecordingTool.TOOL_NAME,
      description:
        'Starts recording an existing extension/vm browser page and saves the artifact to the provided path or a temporary .webm file.',
      inputSchema: z.toJSONSchema(StartRecordingToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: StartRecordingToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      assertPageCaptureAllowed(pageEntry.id, getRuntimeSuppressionId(this.pageRegistry), pageEntry.page ?? pageEntry);
      if (pageEntry.mode !== 'extension' && pageEntry.mode !== 'vm') {
        return this.error(`Page "${input.pageId}" is in "${pageEntry.mode}" mode and cannot use extension recording`);
      }

      if (input.path) {
        if (!this.paths.isAbsolute(input.path)) {
          return this.error('Recording path must be an absolute path (e.g., /workspace/project/recording.webm)');
        }
        if (this.paths.extname(input.path).toLowerCase() !== '.webm') {
          return this.error('Recording path must end with .webm');
        }
      }

      const result = await this.browserService.startPageRecording(pageEntry.browserId, pageEntry.id, input.path);

      return this.successJson({
        started: true,
        browserId: pageEntry.browserId,
        pageId: pageEntry.id,
        outputPath: result.outputPath,
      });
    });
  }
}
