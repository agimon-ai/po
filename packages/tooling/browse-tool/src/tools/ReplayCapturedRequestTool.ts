/**
 * ReplayCapturedRequestTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Extension-only: the request template never leaves the extension, so there is nothing to run elsewhere
 * - JSON Schema validation for inputs, with no field that could carry a request of its own
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with safeExecute wrapper
 *
 * AVOID:
 * - Accepting a URL, header, body or method from the caller
 * - Complex business logic in execute method
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface ReplayCapturedRequestToolInput extends PageTargetInput {
  /** The capture this request was observed in */
  captureId: string;
  /** The cap-N id of the observed page request */
  requestId: string;
  /** A field the observed request listed, such as json:/params/offset */
  field: string;
  /** The value to write there: an integer, or text for a text field */
  value: number | string;
}

const EXTENSION_ONLY = 'Replaying a captured request is available in extension mode only';

export const ReplayCapturedRequestToolInputSchema = z.strictObject({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  captureId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/u)
    .describe('The captureId of the live capture that was armed with replayable true'),
  requestId: z
    .string()
    .regex(/^cap-\d{1,9}$/u)
    .describe('The cap-N id of the page request to replay, as listed with its replayFields'),
  field: z
    .string()
    .min(1)
    .max(1024)
    .describe('One replayFields entry of that request, exactly as listed, such as query:input|json:/params/offset'),
  value: z
    .union([z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), z.string().max(2048)])
    .describe(
      'The value to write. A number field takes an integer; a text field takes text up to 2048 characters, such as a cursor from the previous page',
    ),
});

export class ReplayCapturedRequestTool extends BaseTool<ReplayCapturedRequestToolInput> {
  static readonly TOOL_NAME = 'browser_replay_captured_request';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ReplayCapturedRequestToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ReplayCapturedRequestTool.TOOL_NAME,
      description:
        'Available in extension mode only. Fetches again a GET or POST request the page itself made on the capture origin, from inside that page with its own session, with exactly one listed field (a number or text in the query, form body or JSON, or a number in the path) set to the given value, and returns the JSON body. Only that value is rewritten where it stands; every other byte of the request stays as the page sent it. At most 19 replays per capture, one at a time, no retry of a failed page. The request headers and body never leave the extension. Arm the capture with replayable true before the page makes the request.',
      inputSchema: z.toJSONSchema(ReplayCapturedRequestToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ReplayCapturedRequestToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      return this.executeWithMode(
        ReplayCapturedRequestTool.TOOL_NAME,
        pageEntry.id,
        input as unknown as Record<string, unknown>,
        async () => this.error(EXTENSION_ONLY),
      );
    });
  }
}
